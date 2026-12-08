import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import test from 'node:test';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript') as typeof import('typescript');

registerHooks({
  resolve(specifier, context, next) {
    const parent = context.parentURL;
    if (parent?.includes('/packages/core/src/') && (specifier.startsWith('./') || specifier.startsWith('../')) && specifier.endsWith('.js')) {
      const candidate = join(dirname(fileURLToPath(parent)), specifier).replace(/\.js$/, '.ts');
      if (existsSync(candidate)) return { url: pathToFileURL(candidate).href, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.includes('/packages/core/src/') && url.endsWith('.ts')) {
      const path = fileURLToPath(url);
      const source = ts.transpileModule(readFileSync(path, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
        fileName: path
      }).outputText;
      return { format: 'module', source, shortCircuit: true };
    }
    return next(url, context);
  }
});

const SECRET = 'SECRET_MESSAGE_BODY_9f3a';

const SHARED = [
  'writer_claim',
  'ensure_mcp',
  'resolve_file_policy',
  'ingest_mailbox',
  'auto_claim_task',
  'claim_next_run',
  'ensure_workspace',
  'resolve_workspace',
  'pack_turn',
  'build_system_prompt',
  'before_turn_hook',
  'pick_turn_tools',
  'before_model',
  'ready'
] as const;

async function loadKernel() {
  const [{ createMemorySurfaceStore }, { ExtensionRegistry }, { runSessionKernel }] = await Promise.all([
    import('../src/session/surface-store.ts'),
    import('../src/extensions/extension-registry.ts'),
    import('../src/turn/kernel.ts')
  ]);
  return { createMemorySurfaceStore, ExtensionRegistry, runSessionKernel };
}


function startupEvents(events: Array<{ kind: string; payload?: Record<string, unknown> }>) {
  return events.filter((event) => event.kind === 'startup_phase');
}

async function createHost(t: { after(fn: () => void): void }, opts?: { throwTrace?: boolean; abort?: boolean; slowPrompt?: boolean }) {
  const { createMemorySurfaceStore, ExtensionRegistry } = await loadKernel();
  const surface = createMemorySurfaceStore();
  const agent = {
    id: 'agent-1',
    name: 'Test',
    role: 'assistant',
    instructions: 'test',
    capabilities: [] as string[]
  };
  const session = surface.createSession({ title: 'startup', mode: 'chat', agentId: agent.id });
  surface.appendMessage(session.id, 'user', [{ type: 'text', text: SECRET }]);
  const events: Array<{ kind: string; payload?: Record<string, unknown> }> = [];
  let modelCalls = 0;
  const controller = new AbortController();
  if (opts?.abort) controller.abort();
  const host = {
    store: {
      getSession: (id: string) => surface.getSession(id),
      updateSession: (id: string, patch: Parameters<typeof surface.updateSession>[1]) =>
        surface.updateSession(id, patch),
      foldMessages: (id: string) => surface.foldMessages(id),
      appendMessage: surface.appendMessage.bind(surface),
      appendReplacement: surface.appendReplacement.bind(surface),
      hideByKey: surface.hideByKey.bind(surface),
      hideRange: surface.hideRange.bind(surface),
      listSurfaceNodes: surface.listSurfaceNodes.bind(surface),
      claimInbox: surface.claimInbox.bind(surface),
      enqueueSteer: surface.enqueueSteer.bind(surface),
      claimWriter: surface.claimWriter.bind(surface),
      releaseWriter: surface.releaseWriter.bind(surface),
      getAgent: (id: string) => (id === agent.id ? agent : undefined),
      getTask: () => undefined,
      listApprovals: () => [],
      getDaemonControl: () => undefined
    },
    repoRoot: createTempDir(t, 'startup-repo-'),
    stateDir: createTempDir(t, 'startup-state-'),
    tools: [],
    modelAdapter: { name: 'stub', runTurn: async () => ({ stopReason: 'end' as const, assistantParts: [] }) },
    promptBuilder: {
      lastCognitivePhaseBySession: new Map(),
      getRouting: () => undefined,
      buildMemoryAppendix: async () => '',
      buildStablePrefix: () => 'stable',
      buildSystemPrompt: async () => {
        if (opts?.slowPrompt) await delay(40);
        return 'system';
      }
    },
    mcpManager: { ensureLoaded: async () => undefined },
    extensionRegistry: new ExtensionRegistry(),
    maxTurnsPerRun: 2,
    turnShapeBySession: new Map(),
    cumulativeInputTokensBySession: new Map(),
    sessionAbortControllers: new Map([[session.id, controller]]),
    emitTrace: (_sessionId: string, event: { kind: string; payload?: Record<string, unknown> }) => {
      events.push(event);
      if (opts?.throwTrace && event.kind === 'startup_phase') throw new Error('trace failed');
    },
    mergeSessionMetadata: (id: string, patch: Record<string, unknown>) => {
      const current = surface.getSession(id)!;
      return surface.updateSession(id, { metadata: { ...current.metadata, ...patch } });
    },
    ensureWorkspaceRoot: async () => undefined,
    ingestMailbox: async () => undefined,
    autoClaimTask: async () => undefined,
    mergedFilePolicy: async () => undefined,
    autoCompact: async () => ({}),
    prepareMessagesForModel: async (_session: unknown, messages: unknown) => messages,
    applyOptionalFoldBudget: (_session: unknown, folded: unknown) => folded,
    resolveImageDataUrl: async () => undefined,
    runTurnWithRetries: async () => {
      modelCalls += 1;
      return { stopReason: 'end' as const, assistantParts: [{ type: 'text' as const, text: 'done' }] };
    },
    filterValidToolCalls: () => [],
    checkToolApprovals: async () => 'proceed' as const,
    executeToolCalls: async () => [],
    processToolResults: () => undefined,
    handleTurnCompletion: async (current: { id: string }) => surface.updateSession(current.id, { status: 'idle' })
  };
  return { host, session, events, modelCalls: () => modelCalls };
}

test('reference kernel keeps normal and truncated saved shot identities [AC:trace-stream-retention#AC-1]', async (t) => {
  const { runSessionKernel } = await loadKernel();
  const { host, session } = await createHost(t);
  let count = 0;
  host.runTurnWithRetries = async () => {
    count += 1;
    return {
      stopReason: 'end' as const,
      assistantParts: [{ type: 'text' as const, text: count === 1 ? 'partial' : 'continued' }],
      ...(count === 1 ? { truncated: true, finishReason: 'length' } : {}),
    };
  };
  const ids: string[] = [];
  await runSessionKernel(host, session.id, {
    onModelStreamChunk(chunk) {
      if (chunk.type === 'assistant_saved') ids.push(chunk.messageId);
    },
  });
  const messages = host.store.foldMessages(session.id).filter(message => message.role === 'assistant');
  assert.equal(messages.length, 2);
  assert.deepEqual(ids, messages.map(message => message.id));
});

test('reference kernel preserves the spin-abort shot after rewind [AC:trace-stream-retention#AC-1]', async (t) => {
  const { ReasoningSpinWatchdog } = await import('@ppeng/agent-loop');
  t.mock.method(ReasoningSpinWatchdog.prototype, 'noteParts', () => 'test spin stop');
  const { runSessionKernel } = await loadKernel();
  const { host, session } = await createHost(t);
  const ids: string[] = [];
  await runSessionKernel(host, session.id, {
    onModelStreamChunk(chunk) {
      if (chunk.type === 'assistant_saved') ids.push(chunk.messageId);
    },
  });
  const messages = host.store.foldMessages(session.id).filter(message => message.role === 'assistant');
  assert.equal(messages.length, 1);
  assert.deepEqual(ids, messages.map(message => message.id));
});

test('reference kernel discards a truncated complete tool wave and retries safely [AC:trace-stream-retention#AC-1] [AC:trace-stream-retention#AC-3]', async (t) => {
  const { runSessionKernel } = await loadKernel();
  const { host, session } = await createHost(t);
  let count = 0;
  host.runTurnWithRetries = async () => count++ === 0 ? {
    stopReason: 'tool_use' as const, truncated: true, finishReason: 'length',
    assistantParts: [{ type: 'tool_call' as const, toolCallId: 'truncated-complete', name: 'echo', input: {} }],
  } : { stopReason: 'end' as const, assistantParts: [{ type: 'text' as const, text: 'recovered answer' }] };
  const ids: string[] = [];
  await runSessionKernel(host, session.id, { onModelStreamChunk(chunk) {
    if (chunk.type === 'assistant_saved') ids.push(chunk.messageId);
  } });
  const messages = host.store.foldMessages(session.id).filter(m => m.role === 'assistant');
  assert.equal(messages.length, 1);
  assert.equal(messages.flatMap(m => m.parts).some(p => p.type === 'tool_call'), false);
  assert.deepEqual(ids, messages.map(m => m.id));
});

test('reference kernel does not publish a retained shot when checkpoint persistence fails [AC:trace-stream-retention#AC-1]', async (t) => {
  const { runSessionKernel } = await loadKernel();
  const { host, session } = await createHost(t);
  host.runTurnWithRetries = async () => ({
    stopReason: 'end' as const, truncated: true,
    assistantParts: [{ type: 'text' as const, text: 'partial reply' }],
  });
  const update = host.store.updateSession;
  host.store.updateSession = (id, patch) => {
    if (patch.metadata?.stepCheckpoints) throw new Error('checkpoint write failed');
    return update(id, patch);
  };
  const ids: string[] = [];
  await assert.rejects(runSessionKernel(host, session.id, {
    onModelStreamChunk(chunk) {
      if (chunk.type === 'assistant_saved') ids.push(chunk.messageId);
    },
  }), /checkpoint write failed/);
  assert.deepEqual(ids, []);
});

test('reference kernel rejects a refused checkpoint without announcing a save [AC:trace-stream-retention#AC-1]', async (t) => {
  const { runSessionKernel } = await loadKernel();
  const { host, session } = await createHost(t);
  host.runTurnWithRetries = async () => ({
    stopReason: 'end' as const, truncated: true,
    assistantParts: [{ type: 'text' as const, text: 'partial reply' }],
  });
  host.store.listSurfaceNodes = () => [];
  const ids: string[] = [];
  await assert.rejects(runSessionKernel(host, session.id, {
    onModelStreamChunk(chunk) {
      if (chunk.type === 'assistant_saved') ids.push(chunk.messageId);
    },
  }), /Cannot commit retained assistant reply: empty-log/);
  assert.deepEqual(ids, []);
});

test('kernel records shared startup phases without message text [AC:bot-startup-trace#AC-1] [AC:bot-startup-trace#AC-5]', async (t) => {
  const { runSessionKernel } = await loadKernel();
  const { host, session, events } = await createHost(t, { slowPrompt: true });
  await runSessionKernel(host, session.id);
  const phases = startupEvents(events);
  const names = phases.map((event) => event.payload?.phase);
  for (const name of SHARED) assert.ok(names.includes(name), `missing ${name}`);
  const ready = phases.filter((event) => event.payload?.phase === 'ready');
  assert.equal(ready.length, 1);
  const summary = ready[0]!.payload!;
  assert.equal(summary.scope, 'kernel');
  assert.equal(summary.slowest, 'build_system_prompt');
  assert.equal((summary.phases as Record<string, number>).writer_claim >= 0, true);
  assert.equal(typeof (summary.phases as Record<string, number>).before_model, 'number');
  const beforeModel = phases.find((event) => event.payload?.phase === 'before_model');
  assert.equal(typeof beforeModel?.payload?.durationMs, 'number');
  assert.ok((beforeModel?.payload?.durationMs as number) >= 0);
  const blob = JSON.stringify(phases);
  assert.equal(blob.includes(SECRET), false);
  assert.equal(blob.includes('http'), false);
});

test('abandoned start emits exactly one ready summary [AC:bot-startup-trace#AC-2]', async (t) => {
  const { runSessionKernel } = await loadKernel();
  const { host, session, events, modelCalls } = await createHost(t, { abort: true });
  const ended = await runSessionKernel(host, session.id);
  assert.equal(modelCalls(), 0);
  assert.equal(ended.status, 'failed');
  const ready = startupEvents(events).filter((event) => event.payload?.phase === 'ready');
  assert.equal(ready.length, 1);
  const summary = ready[0]!.payload!;
  assert.equal(typeof summary.durationMs, 'number');
  assert.equal(typeof summary.slowest, 'string');
  assert.equal(typeof summary.slowestMs, 'number');
  assert.equal(typeof (summary.phases as Record<string, number>).writer_claim, 'number');
  assert.equal(JSON.stringify(ready).includes(SECRET), false);
});

test('throwing startup trace does not fail the turn [AC:bot-startup-trace#AC-6]', async (t) => {
  const { runSessionKernel } = await loadKernel();
  const { host, session, events, modelCalls } = await createHost(t, { throwTrace: true, slowPrompt: true });
  const ended = await runSessionKernel(host, session.id);
  assert.equal(ended.status, 'idle');
  assert.equal(modelCalls(), 1);
  const ready = startupEvents(events).filter((event) => event.payload?.phase === 'ready');
  assert.equal(ready.length, 1);
  assert.equal(ready[0]!.payload?.slowest, 'build_system_prompt');
  const beforeModel = startupEvents(events).find((event) => event.payload?.phase === 'before_model');
  const beforeModelMs = beforeModel?.payload?.durationMs as number;
  assert.ok(beforeModelMs <= 1, `before_model durationMs=${beforeModelMs}`);
});

test('fast kernel timings use the summary and long startup gets a warning [AC:session-review-runtime#AC-3]', async (t) => {
  const { startupTraceDisposition } = await import('../src/observability/startup-phase.ts');
  const phase = {scope:'kernel' as const,phase:'pack_turn',durationMs:3};
  assert.equal(startupTraceDisposition(phase),'summary');
  assert.equal(startupTraceDisposition({...phase,durationMs:1200}),'detail');
  assert.equal(startupTraceDisposition({...phase,phase:'ready',durationMs:1000}),'detail');
  assert.equal(startupTraceDisposition({...phase,phase:'ready',durationMs:50000}),'warn');
  assert.equal(startupTraceDisposition({...phase,phase:'ready',durationMs:135000}),'warn');
  assert.equal(startupTraceDisposition({scope:'prompt',phase:'skill_catalog',durationMs:3}),'summary');
  assert.equal(startupTraceDisposition({scope:'prompt',phase:'skill_catalog',durationMs:135000}),'warn');
  assert.equal(startupTraceDisposition({scope:'kernel',phase:'build_system_prompt',durationMs:135000}),'warn');
  assert.equal(startupTraceDisposition({scope:'wake',phase:'queue_wait',durationMs:3}),'summary');
  assert.equal(startupTraceDisposition({scope:'wake',phase:'queue_wait',durationMs:111000}),'warn');
});
