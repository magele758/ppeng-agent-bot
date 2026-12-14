import { describe, expect, it, vi } from 'vitest';
import {
  checkToolApprovals,
  DEFAULT_TOOL_RESULT_MAX_CHARS,
  envToolResultMaxChars,
  executeSingleTool,
  executeToolCalls,
  resultsToPersist,
  filterValidToolCalls,
  pairedToolCallIdsFromMessages,
  processToolResults,
  runTurnWithRetries,
  truncateToolContent,
  type CompletedWaveItem,
  type ToolLoopHost,
} from './tool-loop.js';
import type { ApprovalRecord, MessagePart, RunContext, SessionRecord, ToolCallPart, ToolContract } from '../types.js';
import { linkAbortParent } from './abort-lineage.js';

const ctx = { session: { id: 's1', metadata: {} } } as unknown as RunContext;

function host(overrides: Partial<ToolLoopHost> = {}): ToolLoopHost & { appended: unknown[]; traces: string[] } {
  const appended: unknown[] = [];
  const traces: string[] = [];
  return {
    appended,
    traces,
    env: {},
    appendMessage: (_sid, role, parts) => {
      appended.push({ role, parts });
    },
    listApprovals: () => [],
    createApproval: (input) =>
      ({ id: 'ap', status: 'pending', createdAt: '', ...input }) as never,
    deleteApproval: () => undefined,
    getTask: () => undefined,
    updateTask: () => undefined,
    emitTrace: (_sid, ev) => {
      traces.push(ev.kind);
    },
    ...overrides,
  };
}

function tool(
  name: string,
  execute: ToolContract<Record<string, unknown>>['execute'],
  extra: Partial<ToolContract<Record<string, unknown>>> = {}
): ToolContract<Record<string, unknown>> {
  return {
    name,
    description: name,
    inputSchema: { type: 'object' },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    execute,
    ...extra,
  };
}

const call = (name: string, input: Record<string, unknown>, id = `tc-${name}`): ToolCallPart => ({
  type: 'tool_call',
  toolCallId: id,
  name,
  input,
});

describe('JSON unavailable source turn scope', () => {
  const missing = (ref: unknown) => JSON.stringify({ error_code: 'SOURCE_UNAVAILABLE', ref });
  const context = (id: string, writer: string, signal?: AbortSignal): RunContext => ({
    ...ctx, session: { ...ctx.session, id, activeWriterRunId: writer }, abortSignal: signal
  });

  it('surfaces once across child scopes and resets for the next turn [AC:memory-read-source-unavailable#AC-1]', async () => {
    const root = new AbortController(), firstChild = new AbortController(), secondChild = new AbortController();
    linkAbortParent(firstChild.signal, root.signal);
    linkAbortParent(secondChild.signal, root.signal);
    const abortTurn = vi.fn();
    const h = host({ abortTurn });
    const execute = vi.fn(async (_c: RunContext, args: Record<string, unknown>) => ({ ok: false, content: missing(args.ref) }));
    const tools = [tool('history_read', execute)];
    const run = (scope: RunContext, ref: string) => executeSingleTool(h, tools, call('history_read', { ref }), scope, false, scope.session.id);
    const first = await run(context('json-signal', 'writer', firstChild.signal), 'source:one');
    expect(first.content).toBe(missing('source:one'));
    expect(abortTurn).not.toHaveBeenCalled();
    const repeated = await run(context('json-signal', 'writer', secondChild.signal), 'source:one');
    expect(repeated.content).toBe('Source unavailable. Stopped this turn. Do not call this tool again.');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(abortTurn).toHaveBeenCalledWith('json-signal', root.signal);
    expect(h.traces).toContain('recovery_abort');
    expect((await run(context('json-signal', 'writer', root.signal), 'source:two')).content).toBe(missing('source:two'));
    expect((await run(context('json-signal', 'writer', new AbortController().signal), 'source:one')).content).toBe(missing('source:one'));
    expect(execute).toHaveBeenCalledTimes(3);
  });

  it('isolates the signal-less fallback by session and writer [AC:memory-read-source-unavailable#AC-1]', async () => {
    const h = host();
    const execute = vi.fn(async (_c: RunContext, args: Record<string, unknown>) => ({ ok: false, content: missing(args.ref) }));
    const tools = [tool('memory_read', execute)];
    const run = (scope: RunContext) => executeSingleTool(h, tools, call('memory_read', { ref: 'source:fallback' }), scope, false, scope.session.id);
    expect((await run(context('json-fallback', 'one'))).content).toBe(missing('source:fallback'));
    expect((await run(context('json-fallback', 'one'))).content).toContain('Stopped this turn');
    expect(execute).toHaveBeenCalledTimes(1);
    expect((await run(context('json-fallback', 'two'))).content).toBe(missing('source:fallback'));
    expect((await run(context('json-other-session', 'one'))).content).toBe(missing('source:fallback'));
    expect(execute).toHaveBeenCalledTimes(3);
  });
});

function captureHost(redactSecrets?: (text: string) => string) {
  const payloads: Array<{ kind: string; payload?: Record<string, unknown> }> = [];
  const h = host({
    emitTrace: (_sid, ev) => {
      payloads.push(ev as { kind: string; payload?: Record<string, unknown> });
    },
    ...(redactSecrets ? { redactSecrets } : {}),
  });
  return { h, payloads };
}

describe('tool result truncation knobs', () => {
  it('defaults to 120k and honors both env keys (legacy RAW_AGENT_* wins)', () => {
    expect(envToolResultMaxChars({})).toBe(DEFAULT_TOOL_RESULT_MAX_CHARS);
    expect(DEFAULT_TOOL_RESULT_MAX_CHARS).toBe(120_000);
    expect(envToolResultMaxChars({ TOOL_RESULT_MAX_CHARS: '500' })).toBe(500);
    expect(envToolResultMaxChars({ RAW_AGENT_TOOL_RESULT_MAX_CHARS: '900' })).toBe(900);
    expect(
      envToolResultMaxChars({ RAW_AGENT_TOOL_RESULT_MAX_CHARS: '900', TOOL_RESULT_MAX_CHARS: '500' })
    ).toBe(900);
    expect(envToolResultMaxChars({ RAW_AGENT_TOOL_RESULT_MAX_CHARS: 'abc' })).toBe(120_000);
    expect(envToolResultMaxChars({ RAW_AGENT_TOOL_RESULT_MAX_CHARS: '0' })).toBe(120_000);
    expect(envToolResultMaxChars({ RAW_AGENT_TOOL_RESULT_MAX_CHARS: '99.7' })).toBe(99);
  });

  it('keeps head and tail when truncating', () => {
    expect(truncateToolContent('short', 100)).toBe('short');
    const out = truncateToolContent('a'.repeat(50) + 'b'.repeat(50), 20);
    expect(out.startsWith('a'.repeat(10))).toBe(true);
    expect(out.endsWith('b'.repeat(10))).toBe(true);
    expect(out).toContain('80 chars truncated');
  });
});

describe('executeSingleTool', () => {
  it('returns a structured unknown_tool result with did_you_mean', async () => {
    const h = host();
    const r = await executeSingleTool(h, [tool('read_file', async () => ({ ok: true, content: '' }))], call('read_fil', {}), ctx, false, 's1');
    expect(r.ok).toBe(false);
    expect(r.problem?.code).toBe('UNKNOWN_TOOL');
    const payload = JSON.parse(r.content) as { did_you_mean?: string; error_code: string };
    expect(payload.error_code).toBe('UNKNOWN_TOOL');
    expect(payload.did_you_mean).toBe('read_file');
  });

  it('gates dirty {raw} arguments unless disabled', async () => {
    const t = tool('echo', async (_c, args) => ({ ok: true, content: JSON.stringify(args) }));
    const gated = await executeSingleTool(host(), [t], call('echo', { raw: '{bad' }), ctx, false, 's1');
    expect(gated.ok).toBe(false);
    expect(gated.problem?.code).toBe('DIRTY_TOOL_ARGS_RAW');
    const passed = await executeSingleTool(host({ gateDirtyInput: false }), [t], call('echo', { raw: '{bad' }), ctx, false, 's1');
    expect(passed.ok).toBe(true);
  });

  it('blocks external AI tools unless allowed', async () => {
    const t = tool('claude_code', async () => ({ ok: true, content: 'x' }), { isExternal: true });
    const blocked = await executeSingleTool(host(), [t], call('claude_code', {}), ctx, false, 's1');
    expect(blocked.problem?.code).toBe('TOOL_DISABLED_IN_SESSION');
    const allowed = await executeSingleTool(host(), [t], call('claude_code', {}), ctx, true, 's1');
    expect(allowed.ok).toBe(true);
    expect(allowed.isExternal).toBe(true);
  });

  it.each([undefined, 'schema changed'])('rejects a capability pin mismatch before hooks or execution (reason: %s)', async (reason) => {
    const execute = vi.fn(async () => ({ ok: true, content: 'unexpected' }));
    const runLifecycleHook = vi.fn(async () => ({}));
    const checkCapabilityPin = vi.fn(() => ({ ok: false, reason, expected: 'old', actual: 'new' }));
    const h = host({ checkCapabilityPin, runLifecycleHook });
    const t = tool('pinned', execute);
    const result = await executeSingleTool(h, [t], call('pinned', {}), ctx, false, 's1');
    expect(checkCapabilityPin).toHaveBeenCalledWith('pinned', t.inputSchema);
    expect(result).toMatchObject({ ok: false, problem: { code: 'SCHEMA_PIN_MISMATCH', status: 409 } });
    expect(JSON.parse(result.content)).toEqual({
      error: 'schema_pin_mismatch', reason: reason ?? 'CBOM schema pin failed', expected: 'old', actual: 'new',
    });
    expect(h.traces).toEqual(['capability_pin_fail']);
    expect(runLifecycleHook).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('executes a tool after a successful capability pin check', async () => {
    const execute = vi.fn(async () => ({ ok: true, content: 'done' }));
    const h = host({ checkCapabilityPin: () => ({ ok: true }) });
    const result = await executeSingleTool(h, [tool('pinned', execute)], call('pinned', {}), ctx, false, 's1');
    expect(result).toMatchObject({ ok: true, content: 'done' });
    expect(execute).toHaveBeenCalledOnce();
    expect(h.traces).toEqual(['tool_start']);
  });

  it('truncates using the env threshold and exports a span on success and on throw', async () => {
    const spans: Array<{ toolName: string; ok: boolean }> = [];
    const h = host({
      env: { RAW_AGENT_TOOL_RESULT_MAX_CHARS: '40' },
      exportToolSpan: ({ toolName, ok, durationMs }) => {
        expect(durationMs).toBeGreaterThanOrEqual(0);
        spans.push({ toolName, ok });
      },
    });
    const big = tool('big', async () => ({ ok: true, content: 'x'.repeat(1000) }));
    const boom = tool('boom', async () => {
      throw new Error('kaboom');
    });
    const r1 = await executeSingleTool(h, [big, boom], call('big', {}), ctx, false, 's1');
    expect(r1.content.length).toBeLessThan(120);
    expect(r1.content).toContain('chars truncated');
    const r2 = await executeSingleTool(h, [big, boom], call('boom', {}), ctx, false, 's1');
    expect(r2.ok).toBe(false);
    expect(r2.content).toBe('kaboom');
    expect(r2.problem?.code).toBe('TOOL_UNHANDLED_EXCEPTION');
    expect(spans).toEqual([
      { toolName: 'big', ok: true },
      { toolName: 'boom', ok: false },
    ]);
    expect(h.traces).toContain('tool_start');
  });

  it('a throwing exportToolSpan never fails the tool', async () => {
    const h = host({
      exportToolSpan: () => {
        throw new Error('otel down');
      },
    });
    const r = await executeSingleTool(h, [tool('ok', async () => ({ ok: true, content: 'fine' }))], call('ok', {}), ctx, false, 's1');
    expect(r).toMatchObject({ ok: true, content: 'fine' });
  });

  it('honors pre_tool_use block / input rewrite and runs post_tool_use', async () => {
    const phases: string[] = [];
    const h = host({
      runLifecycleHook: async (input) => {
        phases.push(input.phase);
        if (input.phase === 'pre_tool_use') {
          if (input.tool === 'deny') return { permissionDecision: 'block', message: 'nope' };
          return { input: { rewritten: true } };
        }
        return {};
      },
    });
    const echo = tool('echo', async (_c, args) => ({ ok: true, content: JSON.stringify(args) }));
    const deny = tool('deny', async () => ({ ok: true, content: 'should not run' }));
    const r1 = await executeSingleTool(h, [echo, deny], call('echo', { a: 1 }), ctx, false, 's1');
    expect(JSON.parse(r1.content)).toEqual({ rewritten: true });
    const r2 = await executeSingleTool(h, [echo, deny], call('deny', {}), ctx, false, 's1');
    expect(r2.ok).toBe(false);
    expect(r2.problem?.code).toBe('PRE_TOOL_USE_BLOCKED');
    expect(phases).toEqual(['pre_tool_use', 'post_tool_use', 'pre_tool_use']);
  });

  it.each([false, true])('captures rewritten input for compensation and tolerates snapshot failure (throws: %s)', async (throws) => {
    const snapshot = { previous: 'value' };
    const captureSnapshot = vi.fn(async () => {
      if (throws) throw new Error('snapshot unavailable');
      return snapshot;
    });
    const execute = vi.fn(async () => ({ ok: true, content: 'done' }));
    const completed: CompletedWaveItem[] = [];
    const h = host({ runLifecycleHook: async () => ({ input: { rewritten: true } }) });
    const t = tool('write', execute, { captureSnapshot });
    const result = await executeSingleTool(h, [t], call('write', {}), ctx, false, 's1', completed);
    expect(result.ok).toBe(true);
    expect(captureSnapshot).toHaveBeenCalledWith(ctx, { rewritten: true });
    expect(execute).toHaveBeenCalledWith(ctx, { rewritten: true });
    expect(completed).toEqual([{
      tool: t, toolCallId: 'tc-write', args: { rewritten: true }, snapshot: throws ? undefined : snapshot, context: ctx,
    }]);
  });

  it('redacts non-shell tool output', async () => {
    const h = host({
      redactSecrets: (s) => s.replace(/sk-\w+/g, '[redacted]'),
    });
    const read = tool('read_file', async () => ({ ok: true, content: 'file sk-abc123 tail' }));
    const r = await executeSingleTool(h, [read], call('read_file', { path: 'a.txt' }), ctx, false, 's1');
    expect(r.content).toBe('file [redacted] tail');
    expect(r.content).not.toContain('sk-abc123');
  });

  it('redacts shell-like output and prefers archived content over truncation', async () => {
    const h = host({
      env: { TOOL_RESULT_MAX_CHARS: '10' },
      redactSecrets: (s) => s.replace(/sk-\w+/g, '[redacted]'),
      archiveToolResult: ({ content }) => (content.length > 10 ? `archived:${content.length}` : content),
    });
    const bash = tool('bash', async () => ({ ok: true, content: 'token sk-abc123 leaked here' }));
    const r = await executeSingleTool(h, [bash], call('bash', { command: 'env' }), ctx, false, 's1');
    expect(r.content).toMatch(/^archived:/);
    expect(r.content).not.toContain('sk-abc123');
  });
});

describe('executeToolCalls', () => {
  it('runs in waves of maxParallel and compensates completed items when any result fails', async () => {
    const running: number[] = [];
    let concurrent = 0;
    let peak = 0;
    const slow = (name: string, ok = true) =>
      tool(name, async () => {
        concurrent += 1;
        peak = Math.max(peak, concurrent);
        running.push(concurrent);
        await new Promise((r) => setTimeout(r, 5));
        concurrent -= 1;
        return { ok, content: name };
      });
    const compensate = vi.fn(async (_items: CompletedWaveItem[]) => undefined);
    const h = host({ compensate });
    const tools = [slow('a'), slow('b'), slow('c'), slow('d', false)];
    const results = await executeToolCalls(
      h,
      tools,
      [call('a', {}), call('b', {}), call('c', {}), call('d', {})],
      ctx,
      false,
      's1',
      2
    );
    expect(results.map((r) => r.ok)).toEqual([true, true, true, false]);
    expect(peak).toBeLessThanOrEqual(2);
    expect(compensate).toHaveBeenCalledTimes(1);
    const items = compensate.mock.calls[0]![0];
    expect(items.map((i) => i.toolCallId)).toEqual(['tc-a', 'tc-b', 'tc-c', 'tc-d']);
  });

  it('marks a rolled-back success as a failure', async () => {
    const h = host({
      compensate: async (items) => ({
        compensated: items.filter((item) => item.tool.name === 'write_file').map((item) => item.toolCallId),
      }),
    });
    const results = await executeToolCalls(
      h,
      [
        tool('write_file', async () => ({ ok: true, content: 'wrote' })),
        tool('bash', async () => ({ ok: false, content: 'boom' })),
      ],
      [call('write_file', { path: 'a.txt' }), call('bash', { command: 'false' })],
      ctx,
      false,
      's1',
      4
    );
    expect(results[0]).toMatchObject({ ok: false });
    expect(results[0]?.content).toContain('Rolled back');
    expect(results[1]?.ok).toBe(false);
  });

  it('does not compensate when every result is ok', async () => {
    const compensate = vi.fn(async () => undefined);
    const h = host({ compensate });
    await executeToolCalls(h, [tool('a', async () => ({ ok: true, content: '' }))], [call('a', {})], ctx, false, 's1', 4);
    expect(compensate).not.toHaveBeenCalled();
  });
});

describe('filterValidToolCalls', () => {
  it('drops external tool calls when not allowed and writes a 403 problem tool_result', () => {
    const h = host();
    const ext = tool('codex_exec', async () => ({ ok: true, content: '' }), { isExternal: true });
    const plain = tool('ls', async () => ({ ok: true, content: '' }));
    const kept = filterValidToolCalls(h, [ext, plain], [call('codex_exec', {}), call('ls', {})], false, 's1');
    expect(kept.map((c) => c.name)).toEqual(['ls']);
    expect(h.appended).toHaveLength(1);
    const first = h.appended[0] as { role: string; parts: Array<{ type: string; ok?: boolean }> };
    expect(first.role).toBe('tool');
    expect(first.parts[0]).toMatchObject({ type: 'tool_result', ok: false });
  });
});

describe('checkToolApprovals', () => {
  const session = { id: 's1', metadata: {} } as unknown as SessionRecord;
  const always = (name: string) =>
    tool(name, async () => ({ ok: true, content: '' }), { approvalMode: 'always' });

  function legacyApprovalHash(toolName: string, input: unknown): string {
    const payload = JSON.stringify({ tool: toolName, input });
    let h = 0;
    for (let i = 0; i < payload.length; i++) h = (Math.imul(31, h) + payload.charCodeAt(i)) | 0;
    return Math.abs(h).toString(36);
  }

  it('finds a pre-upgrade approval hashed from unsorted JSON.stringify keys', () => {
    const unsorted = { b: 2, a: 1 };
    const sorted = { a: 1, b: 2 };
    const tools = [always('write_file')];
    expect(legacyApprovalHash('write_file', unsorted)).not.toBe(legacyApprovalHash('write_file', sorted));

    const persist = (status: ApprovalRecord['status']) => {
      const approvals: ApprovalRecord[] = [{
        id: 'legacy',
        sessionId: 's1',
        toolName: 'write_file',
        status,
        reason: 'pre-upgrade',
        args: unsorted,
        idempotencyKey: legacyApprovalHash('write_file', unsorted),
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }];
      const created: string[] = [];
      const h = host({
        listApprovals: () => approvals,
        createApproval: (input) => {
          created.push(input.idempotencyKey ?? '');
          const row = {
            ...input,
            id: 'new',
            status: 'pending' as const,
            createdAt: '2026-02-01T00:00:00.000Z',
            updatedAt: '2026-02-01T00:00:00.000Z',
          };
          approvals.push(row as ApprovalRecord);
          return row as never;
        },
      });
      return { h, created };
    };

    for (const input of [unsorted, sorted]) {
      const approved = persist('approved');
      expect(checkToolApprovals(approved.h, tools, [call('write_file', input, 'ok')], ctx, undefined, session, undefined)).toBe('proceed');
      expect(approved.created).toEqual([]);
      expect(approved.h.appended).toEqual([]);

      const pending = persist('pending');
      expect(checkToolApprovals(pending.h, tools, [call('write_file', input, 'wait')], ctx, undefined, session, undefined)).toBe('waiting');
      expect(pending.created).toEqual([]);

      const rejected = persist('rejected');
      expect(checkToolApprovals(rejected.h, tools, [call('write_file', input, 'no')], ctx, undefined, session, undefined)).not.toBe('waiting');
      expect(rejected.created).toEqual([]);
      expect(rejected.h.appended.length).toBeGreaterThan(0);
    }

    const createdKeys: string[] = [];
    const stored: ApprovalRecord[] = [];
    const fresh = host({
      listApprovals: () => stored,
      createApproval: (input) => {
        createdKeys.push(input.idempotencyKey ?? '');
        const row = {
          ...input,
          id: 'canon',
          status: 'pending' as const,
          createdAt: '2026-03-01T00:00:00.000Z',
          updatedAt: '2026-03-01T00:00:00.000Z',
        };
        stored.push(row as ApprovalRecord);
        return row as never;
      },
    });
    expect(checkToolApprovals(fresh, tools, [call('write_file', unsorted, 'n1')], ctx, undefined, session, undefined)).toBe('waiting');
    expect(createdKeys).toHaveLength(1);
    expect(createdKeys[0]).toBeTruthy();
    expect(createdKeys[0]).not.toBe(legacyApprovalHash('write_file', unsorted));
    expect(checkToolApprovals(fresh, tools, [call('write_file', sorted, 'n2')], ctx, undefined, session, undefined)).toBe('waiting');
    expect(createdKeys).toHaveLength(1);
    expect(stored[0]?.idempotencyKey).toBe(createdKeys[0]);
  });

  it('honors the newest permission decision regardless of row order [AC:pr152-approval-followups#AC-1]', () => {
    const session = { id: 's1', metadata: { permissionMode: 'ask' } } as unknown as SessionRecord;
    const approvals: ApprovalRecord[] = [];
    const h = host({
      listApprovals: () => approvals,
      createApproval: (input) => {
        const row = { ...input, id: 'old', status: 'rejected' as const, createdAt: '2026-10-15T01:00:00.000Z', updatedAt: '2026-10-15T01:00:00.000Z' };
        approvals.push(row);
        return row;
      },
    });
    const calls = [call('bash', { command: 'ls' }, 'c1')];
    const tools = [always('bash')];
    checkToolApprovals(h, tools, calls, ctx, undefined, session, undefined);
    const old = approvals[0]!;
    const newer = { ...old, id: 'new', status: 'approved' as const, createdAt: '2026-10-15T02:00:00.000Z' };
    for (const rows of [[old, newer], [newer, old]]) {
      approvals.splice(0, approvals.length, ...rows);
      expect(checkToolApprovals(h, tools, calls, ctx, undefined, session, undefined)).toBe('proceed');
      expect(h.appended).toEqual([]);
    }
    approvals.push({ ...old, id: 'newest', createdAt: '2026-10-15T03:00:00.000Z' });
    checkToolApprovals(h, tools, calls, ctx, undefined, session, undefined);
    expect(h.appended).toHaveLength(1);
  });

  it('creates one pending approval per call and does not proceed when only one is approved', () => {
    const approvals: Array<{
      id: string;
      sessionId: string;
      toolName: string;
      status: 'pending' | 'approved' | 'rejected';
      idempotencyKey?: string;
    }> = [];
    const h = host({
      listApprovals: (filter) =>
        approvals.filter((approval) => !filter?.status || approval.status === filter.status) as never,
      createApproval: (input) => {
        const row = {
          id: `ap-${approvals.length + 1}`,
          sessionId: input.sessionId,
          toolName: input.toolName,
          status: 'pending' as const,
          idempotencyKey: input.idempotencyKey,
        };
        approvals.push(row);
        return row as never;
      },
    });
    const calls = [call('bash', { command: 'ls' }, 'c1'), call('write_file', { path: 'a.txt' }, 'c2')];
    const tools = [always('bash'), always('write_file')];
    expect(checkToolApprovals(h, tools, calls, ctx, undefined, session, undefined)).toBe('waiting');
    expect(approvals.map((approval) => approval.toolName)).toEqual(['bash', 'write_file']);

    approvals[0]!.status = 'approved';
    expect(checkToolApprovals(h, tools, calls, ctx, undefined, session, undefined)).toBe('waiting');
    expect(approvals).toHaveLength(2);
  });

  it('records a rejection and proceeds only for calls that are already approved', () => {
    const approvals: Array<{
      id: string;
      sessionId: string;
      toolName: string;
      status: 'pending' | 'approved' | 'rejected';
      idempotencyKey?: string;
    }> = [];
    let lists = 0;
    const h = host({
      listApprovals: (filter) => {
        lists += 1;
        return approvals.filter((approval) => !filter?.status || approval.status === filter.status) as never;
      },
      createApproval: (input) => {
        const row = {
          id: `ap-${approvals.length + 1}`,
          sessionId: input.sessionId,
          toolName: input.toolName,
          status: 'pending' as const,
          idempotencyKey: input.idempotencyKey,
        };
        approvals.push(row);
        return row as never;
      },
    });
    const calls = [call('bash', { command: 'ls' }, 'c1'), call('write_file', { path: 'a.txt' }, 'c2')];
    const tools = [always('bash'), always('write_file')];
    const opened = { reported: false, ids: [] as string[] };
    checkToolApprovals(h, tools, calls, ctx, undefined, session, undefined, opened);
    expect(lists).toBe(1);
    expect(opened).toEqual({ reported: true, ids: [] });
    approvals[0]!.status = 'approved';
    approvals[1]!.status = 'rejected';
    const closed = { reported: false, ids: [] as string[] };
    lists = 0;
    expect(checkToolApprovals(h, tools, calls, ctx, undefined, session, undefined, closed)).toBe('proceed');
    expect(lists).toBe(1);
    expect(closed).toEqual({ reported: true, ids: ['c2'] });
    expect(approvals).toHaveLength(2);
    const parts = h.appended.flatMap((entry) => (entry as { parts: Array<{ toolCallId?: string; ok?: boolean; content?: string }> }).parts);
    expect(parts).toEqual([
      expect.objectContaining({
        toolCallId: 'c2',
        ok: false,
        content: 'Approval for write_file was rejected.',
      }),
    ]);
  });

  it('reuses the approval key for ask-mode tools whose approvalMode is never', () => {
    const approvals: Array<{
      id: string;
      sessionId: string;
      toolName: string;
      status: 'pending' | 'approved' | 'rejected';
      idempotencyKey?: string;
    }> = [];
    const h = host({
      listApprovals: (filter) =>
        approvals.filter((approval) => !filter?.status || approval.status === filter.status) as never,
      createApproval: (input) => {
        const row = {
          id: `ap-${approvals.length + 1}`,
          sessionId: input.sessionId,
          toolName: input.toolName,
          status: 'pending' as const,
          idempotencyKey: input.idempotencyKey,
        };
        approvals.push(row);
        return row as never;
      },
    });
    const ask = { id: 's1', metadata: { permissionMode: 'ask' } } as unknown as SessionRecord;
    const spill = tool('spill_tool_result', async () => ({ ok: true, content: 'spilled' }), {
      approvalMode: 'never',
    });
    const calls = [call('spill_tool_result', { uri: 'tool-result://1' }, 'spill-1')];
    expect(checkToolApprovals(h, [spill], calls, ctx, undefined, ask, undefined)).toBe('waiting');
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.idempotencyKey).toBeTruthy();

    approvals[0]!.status = 'approved';
    const closed = { reported: false, ids: [] as string[] };
    expect(checkToolApprovals(h, [spill], calls, ctx, undefined, ask, undefined, closed)).toBe('proceed');
    expect(closed).toEqual({ reported: true, ids: [] });
    expect(approvals).toHaveLength(1);
    expect(h.appended).toHaveLength(0);
  });

  it('writes a result for every call when plan mode blocks one of them', () => {
    const h = host();
    const plan = { id: 's1', metadata: { permissionMode: 'plan' } } as unknown as SessionRecord;
    const tools = [
      tool('read_file', async () => ({ ok: true, content: 'file' }), { approvalMode: 'never' }),
      tool('bash', async () => ({ ok: true, content: 'ran' }), { approvalMode: 'always' }),
    ];
    const decision = checkToolApprovals(
      h,
      tools,
      [call('read_file', { path: 'a.txt' }, 'read-1'), call('bash', { command: 'rm -rf /' }, 'bash-1')],
      ctx,
      undefined,
      plan,
      undefined
    );
    expect(decision).toBe('skip');
    const parts = h.appended.flatMap(
      (entry) => (entry as { parts: Array<{ toolCallId?: string; content?: string }> }).parts
    );
    expect(parts.map((part) => part.toolCallId).sort()).toEqual(['bash-1', 'read-1']);
    expect(parts.find((part) => part.toolCallId === 'read-1')?.content).not.toContain('tool_result_missing');
  });
});

describe('pre_tool_use ask', () => {
  it('reads approvals once across wave chunks and refreshes on resume [AC:pr152-approval-followups#AC-2]', async () => {
    const approvals: ApprovalRecord[] = [];
    const listApprovals = vi.fn(() => approvals);
    const execute = vi.fn(async () => ({ ok: true, content: 'ran' }));
    const h = host({
      listApprovals,
      runLifecycleHook: async () => ({ permissionDecision: 'ask' }),
      createApproval: (input) => {
        const row = { ...input, id: String(approvals.length), status: 'pending' as const, createdAt: '2026-10-15T01:00:00.000Z', updatedAt: '2026-10-15T01:00:00.000Z' };
        approvals.push(row);
        return row;
      },
    });
    const tools = [tool('echo', execute)];
    const calls = [call('echo', {}, 'one'), call('echo', {}, 'two'), call('echo', {}, 'three')];
    const held = await executeToolCalls(h, tools, calls, ctx, false, 's1', 2);
    expect(held.every(result => result.hold === 'approval')).toBe(true);
    expect(listApprovals).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
    approvals.forEach(row => { row.status = 'approved'; });
    const resumed = await executeToolCalls(h, tools, calls, ctx, false, 's1', 2);
    expect(resumed.every(result => result.ok)).toBe(true);
    expect(listApprovals).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledTimes(3);
  });

  it('bypass runs hook ask without opening a card [AC:bypass-full-auto#AC-5]', async () => {
    const h = host({runLifecycleHook: async () => ({permissionDecision:'ask'})});
    const echo = tool('echo', async () => ({ok:true, content:'ran'}));
    const bypass = {...ctx, session:{...ctx.session, metadata:{permissionMode:'bypass'}}};
    const result = await executeSingleTool(h,[echo],call('echo',{a:1}),bypass,false,'s1');
    expect(result.ok).toBe(true); expect(result.hold).toBeUndefined();
  });
  it('holds for approval instead of writing a failure result', async () => {
    const h = host({
      runLifecycleHook: async () => ({ permissionDecision: 'ask', message: 'please confirm' }),
    });
    const echo = tool('echo', async () => ({ ok: true, content: 'ran' }));
    const result = await executeSingleTool(h, [echo], call('echo', { a: 1 }), ctx, false, 's1');
    expect(result.hold).toBe('approval');
    expect(result.content).not.toContain('waiting for approval');
    expect(result.ok).toBe(false);
    expect(h.appended).toEqual([]);
    const held = await executeToolCalls(h, [echo], [call('echo', { a: 1 }, 'hold-1')], ctx, false, 's1', 1);
    const compensate = vi.fn(async () => undefined);
    const withCompensate = host({
      compensate,
      runLifecycleHook: async (input) => (input.tool === 'echo' ? { permissionDecision: 'ask' } : {}),
    });
    const wave = await executeToolCalls(
      withCompensate,
      [echo, tool('write_file', async () => ({ ok: true, content: 'wrote' }))],
      [call('echo', { a: 1 }, 'ask-1'), call('write_file', { path: 'a' }, 'write-1')],
      ctx,
      false,
      's1',
      2
    );
    expect(wave.find((item) => item.toolCallId === 'ask-1')?.hold).toBe('approval');
    expect(wave.find((item) => item.toolCallId === 'write-1')?.ok).toBe(true);
    expect(compensate).not.toHaveBeenCalled();
    expect(held[0]?.hold).toBe('approval');
  });

  it('writes one user-rejected result on resume and does not open another approval', async () => {
    const approvals: Array<{ id: string; status: string; sessionId: string; idempotencyKey?: string }> = [];
    let created = 0;
    let ran = 0;
    const h = host({
      runLifecycleHook: async () => ({ permissionDecision: 'ask', message: 'please confirm' }),
      listApprovals: (filter) =>
        approvals.filter((row) => !filter?.status || row.status === filter.status) as never,
      createApproval: (input) => {
        created += 1;
        const row = { id: `ap-${created}`, status: 'pending', createdAt: '', updatedAt: '', ...input };
        approvals.push(row);
        return row as never;
      },
    });
    const echo = tool('echo', async () => {
      ran += 1;
      return { ok: true, content: 'ran' };
    });
    const toolCall = call('echo', { a: 1 }, 'ask-1');
    const first = await executeSingleTool(h, [echo], toolCall, ctx, false, 's1');
    expect(first.hold).toBe('approval');
    expect(created).toBe(1);
    expect(ran).toBe(0);
    approvals[0]!.status = 'rejected';
    const resumed = await executeToolCalls(h, [echo], [toolCall], ctx, false, 's1', 1);
    expect(created).toBe(1);
    expect(ran).toBe(0);
    expect(resumed).toHaveLength(1);
    expect(resumed[0]?.hold).toBeUndefined();
    expect(resumed[0]?.ok).toBe(false);
    expect(resumed[0]?.content).toBe('用户拒绝');
    processToolResults(h, resultsToPersist(resumed), [toolCall], ctx.session, undefined, 's1');
    expect(h.appended).toHaveLength(1);
    const part = (h.appended[0] as { parts: Array<{ type?: string; content?: string; ok?: boolean }> }).parts[0];
    expect(part?.type).toBe('tool_result');
    expect(part?.content).toBe('用户拒绝');
    expect(part?.ok).toBe(false);
    approvals[0]!.status = 'approved';
    const allowed = await executeSingleTool(h, [echo], toolCall, ctx, false, 's1');
    expect(allowed.ok).toBe(true);
    expect(allowed.content).toBe('ran');
    expect(created).toBe(1);
    expect(ran).toBe(1);
  });

  it('asks again for the same tool and input on a new call, then runs after approval', async () => {
    const approvals: Array<{
      id: string;
      status: string;
      sessionId: string;
      idempotencyKey?: string;
      createdAt: string;
    }> = [];
    let created = 0;
    let ran = 0;
    const h = host({
      runLifecycleHook: async () => ({ permissionDecision: 'ask', message: 'please confirm' }),
      listApprovals: () => approvals as never,
      createApproval: (input) => {
        created += 1;
        const row = {
          id: `ap-${created}`,
          status: 'pending',
          createdAt: `2020-01-0${created}T00:00:00.000Z`,
          updatedAt: '',
          ...input,
        };
        approvals.push(row);
        return row as never;
      },
    });
    const echo = tool('echo', async () => {
      ran += 1;
      return { ok: true, content: 'ran' };
    });
    const first = await executeSingleTool(h, [echo], call('echo', { a: 1 }, 'ask-1'), ctx, false, 's1');
    expect(first.hold).toBe('approval');
    expect(approvals[0]?.idempotencyKey?.startsWith('ask-1:')).toBe(true);
    expect(approvals[0]?.idempotencyKey).not.toBe('ask-1');
    approvals[0]!.status = 'rejected';
    const again = await executeSingleTool(h, [echo], call('echo', { a: 1 }, 'ask-2'), ctx, false, 's1');
    expect(again.hold).toBe('approval');
    expect(again.content).not.toBe('用户拒绝');
    expect(created).toBe(2);
    expect(approvals[1]?.idempotencyKey?.startsWith('ask-2:')).toBe(true);
    expect(approvals[1]?.idempotencyKey).not.toBe(approvals[0]?.idempotencyKey);
    expect(ran).toBe(0);
    approvals[1]!.status = 'approved';
    const allowed = await executeSingleTool(h, [echo], call('echo', { a: 1 }, 'ask-2'), ctx, false, 's1');
    expect(allowed.ok).toBe(true);
    expect(allowed.content).toBe('ran');
    expect(created).toBe(2);
    expect(ran).toBe(1);
  });

  it('asks again when the same tool call id is reused with a different tool or input', async () => {
    const approvals: Array<{
      id: string;
      status: string;
      sessionId: string;
      idempotencyKey?: string;
      createdAt: string;
    }> = [];
    let created = 0;
    let ran = 0;
    const h = host({
      runLifecycleHook: async () => ({ permissionDecision: 'ask', message: 'please confirm' }),
      listApprovals: () => approvals as never,
      createApproval: (input) => {
        created += 1;
        const row = {
          id: `ap-${created}`,
          status: 'pending',
          createdAt: `2020-01-0${created}T00:00:00.000Z`,
          updatedAt: '',
          ...input,
        };
        approvals.push(row);
        return row as never;
      },
    });
    const echo = tool('echo', async () => {
      ran += 1;
      return { ok: true, content: 'ran' };
    });
    const other = tool('other', async () => {
      ran += 1;
      return { ok: true, content: 'other' };
    });
    const tools = [echo, other];
    const approved = await executeSingleTool(h, tools, call('echo', { a: 1 }, 'reuse-1'), ctx, false, 's1');
    expect(approved.hold).toBe('approval');
    expect(created).toBe(1);
    approvals[0]!.status = 'approved';

    const differentInput = await executeSingleTool(h, tools, call('echo', { a: 2 }, 'reuse-1'), ctx, false, 's1');
    expect(differentInput.hold).toBe('approval');
    expect(differentInput.content).not.toBe('用户拒绝');
    expect(created).toBe(2);
    expect(approvals[1]?.idempotencyKey?.startsWith('reuse-1:')).toBe(true);
    expect(approvals[1]?.idempotencyKey).not.toBe(approvals[0]?.idempotencyKey);

    const differentTool = await executeSingleTool(h, tools, call('other', { a: 1 }, 'reuse-1'), ctx, false, 's1');
    expect(differentTool.hold).toBe('approval');
    expect(differentTool.content).not.toBe('用户拒绝');
    expect(created).toBe(3);
    expect(approvals[2]?.idempotencyKey?.startsWith('reuse-1:')).toBe(true);
    expect(approvals[2]?.idempotencyKey).not.toBe(approvals[0]?.idempotencyKey);
    expect(approvals[2]?.idempotencyKey).not.toBe(approvals[1]?.idempotencyKey);
    expect(ran).toBe(0);

    const sameCall = await executeSingleTool(h, tools, call('echo', { a: 1 }, 'reuse-1'), ctx, false, 's1');
    expect(sameCall.ok).toBe(true);
    expect(sameCall.content).toBe('ran');
    expect(created).toBe(3);
    expect(ran).toBe(1);
  });
});

describe('already paired tool results', () => {
  it('deduplicates identical results within a batch with or without a history provider [AC:tool-call-pairing-batch-dedup#AC-1]', () => {
    for (const withHistory of [false, true]) {
      const history = new Set<string>();
      const h = host(withHistory ? { pairedToolCallIds: () => history } : {});
      const r = { toolCallId: 'a', name: 'echo', ok: true, content: 'first result' };
      processToolResults(h, [r, { ...r }], [], ctx.session, undefined, 's1');
      expect(h.appended).toEqual([{ role: 'tool', parts: [expect.objectContaining(r)] }]);
      expect(h.traces).toEqual(['tool_end']);
      expect([...history]).toEqual([]);
    }
  });

  it('keeps every distinct call result in an interleaved duplicate batch [AC:tool-call-pairing-batch-dedup#AC-2]', () => {
    const h = host({ pairedToolCallIds: () => new Set(['old']) });
    const a = { toolCallId: 'a', name: 'echo', ok: true, content: 'from a' };
    const b = { toolCallId: 'b', name: 'echo', ok: false, content: 'failure from b' };
    const old = { toolCallId: 'old', name: 'echo', ok: true, content: 'already recorded' };
    processToolResults(h, [old, b, a, b, old, a], [], ctx.session, undefined, 's1');
    expect(h.appended).toEqual([
      { role: 'tool', parts: [expect.objectContaining(b)] },
      { role: 'tool', parts: [expect.objectContaining(a)] },
    ]);
    expect(h.traces).toEqual(['tool_end', 'tool_end']);
  });

  it('records a new occurrence of a reused id once even when its result repeats [AC:tool-call-pairing-batch-dedup#AC-3]', () => {
    const messages: Array<{ parts: MessagePart[] }> = [
      { parts: [call('echo', {}, 'reused')] },
      { parts: [{ type: 'tool_result', toolCallId: 'reused', name: 'echo', ok: true, content: 'old' }] },
    ];
    const h = host({
      pairedToolCallIds: () => pairedToolCallIdsFromMessages(messages),
      appendMessage: (_sid, _role, parts) => { messages.push({ parts }); },
    });
    messages.push({ parts: [call('echo', { new: true }, 'reused')] });
    const fresh = { toolCallId: 'reused', name: 'echo', ok: true, content: 'new' };
    processToolResults(h, [fresh, { ...fresh }], [], ctx.session, undefined, 's1');
    processToolResults(h, [fresh], [], ctx.session, undefined, 's1');
    expect(messages.flatMap(m => m.parts).filter(p => p.type === 'tool_result').map(p => p.content)).toEqual(['old', 'new']);
  });

  it('does not append a second result for the same tool call id', () => {
    const h = host({
      pairedToolCallIds: () => new Set(['done-1']),
    });
    processToolResults(
      h,
      [
        { toolCallId: 'done-1', name: 'echo', ok: false, content: 'late' },
        { toolCallId: 'open-1', name: 'echo', ok: true, content: 'fresh' },
      ],
      [],
      ctx.session,
      undefined,
      's1'
    );
    const ids = h.appended.flatMap(
      (entry) => (entry as { parts: Array<{ toolCallId?: string }> }).parts.map((part) => part.toolCallId)
    );
    expect(ids).toEqual(['open-1']);
  });

  it('treats a reused id as open until a result follows its latest call', () => {
    const reopened = [
      { parts: [{ type: 'tool_call', toolCallId: 'heuristic_read_dir' }] },
      { parts: [{ type: 'tool_result', toolCallId: 'heuristic_read_dir' }] },
      { parts: [{ type: 'tool_call', toolCallId: 'heuristic_read_dir' }] },
    ];
    expect([...pairedToolCallIdsFromMessages(reopened)]).toEqual([]);
    expect([...pairedToolCallIdsFromMessages(reopened.slice(0, 2))]).toEqual(['heuristic_read_dir']);
    const closedAgain = [
      ...reopened,
      { parts: [{ type: 'tool_result', toolCallId: 'heuristic_read_dir' }] },
    ];
    expect(pairedToolCallIdsFromMessages(closedAgain).has('heuristic_read_dir')).toBe(true);

    const h = host({
      pairedToolCallIds: () => pairedToolCallIdsFromMessages(reopened),
    });
    processToolResults(
      h,
      [{ toolCallId: 'heuristic_read_dir', name: 'echo', ok: true, content: 'new' }],
      [],
      ctx.session,
      undefined,
      's1'
    );
    expect(h.appended).toHaveLength(1);
    expect((h.appended[0] as { parts: Array<{ content?: string }> }).parts[0]?.content).toBe('new');
  });
});

describe('multimodal tool observations', () => {
  it('keeps screenshots after every paired tool result [AC:lcu-computer-use#AC-3]', async () => {
    const h = host();
    const image = { type: 'image' as const, assetId: 'screenshot', mimeType: 'image/png' };
    const r = await executeSingleTool(h, [tool('desktop', async () => ({ ok: true, content: 'observed', images: [image] }))], call('desktop', {}, 'image-call'), ctx, false, 's1');
    expect(r.images).toEqual([image]);
    const { processToolResults } = await import('./tool-loop.js');
    processToolResults(h, [r, { toolCallId: 'other-call', name: 'other', ok: true, content: 'done' }], [], ctx.session, undefined, 's1');
    expect(h.appended.map((m: any) => m.role)).toEqual(['tool','tool','user']);
    expect((h.appended[2] as any).parts).toContainEqual(image);
  });
});

describe('session trace tool_end payload', () => {
  it('[AC:ops-session-trace-repair#AC-1] failed tool_end keeps the command and the real error, with secrets redacted', () => {
    const secret = 'sk-live-secret-value';
    const { h, payloads } = captureHost((text) => text.split(secret).join('[REDACTED:RAW_AGENT_API_KEY]'));
    const toolCall = call('bash', { command: `echo ${secret}` }, 'bash-1');
    processToolResults(
      h,
      [{
        toolCallId: 'bash-1',
        name: 'bash',
        ok: false,
        content: `bash: not found\n[exit_code=127]\n${secret}`,
      }],
      [toolCall],
      ctx.session,
      undefined,
      's1'
    );
    const payload = payloads[0]?.payload ?? {};
    expect(payloads[0]?.kind).toBe('tool_end');
    expect(payload.ok).toBe(false);
    expect(String(payload.input)).toContain('echo');
    expect(String(payload.input)).toContain('[REDACTED:RAW_AGENT_API_KEY]');
    expect(String(payload.input)).not.toContain(secret);
    expect(String(payload.content)).toContain('bash: not found');
    expect(String(payload.content)).toContain('[exit_code=127]');
    expect(String(payload.content)).not.toContain(secret);
  });

  it('[AC:ops-session-trace-repair#AC-2] successful tool_end keeps args and head-tail clips a long body', () => {
    const { h, payloads } = captureHost();
    const body = `${'S'.repeat(100_000)}MIDDLE${'E'.repeat(100_000)}`;
    processToolResults(
      h,
      [{ toolCallId: 'bash-2', name: 'bash', ok: true, content: body }],
      [call('bash', { command: 'ls' }, 'bash-2')],
      ctx.session,
      undefined,
      's1'
    );
    const payload = payloads[0]?.payload ?? {};
    const content = String(payload.content);
    expect(String(payload.input)).toContain('ls');
    expect(content.startsWith('S')).toBe(true);
    expect(content.endsWith('E')).toBe(true);
    expect(content).toContain('chars truncated');
    expect(content).not.toContain('MIDDLE');
    expect(content.length).toBeLessThan(body.length);
  });

  it('[AC:ops-session-trace-repair#AC-4] tool_end records a child session id from metadata or a session reference', () => {
    const { h, payloads } = captureHost();
    processToolResults(
      h,
      [
        {
          toolCallId: 'spawn-1',
          name: 'spawn_subagent',
          ok: true,
          content: 'summary only',
          metadata: { childSessionId: 'child-meta' },
        },
        {
          toolCallId: 'goal-1',
          name: 'goal_dispatch',
          ok: true,
          content: JSON.stringify({ status: 'waiting', reference: 'session:child-ref' }),
        },
        {
          toolCallId: 'mate-1',
          name: 'spawn_teammate',
          ok: true,
          content: 'Spawned teammate mate in session hidden',
          metadata: { teammateSessionId: 'mate-9' },
        },
      ],
      [
        call('spawn_subagent', { prompt: 'look' }, 'spawn-1'),
        call('goal_dispatch', { task: 'go' }, 'goal-1'),
        call('spawn_teammate', { name: 'mate' }, 'mate-1'),
      ],
      ctx.session,
      undefined,
      's1'
    );
    expect(payloads.map((ev) => ev.payload?.childSessionId)).toEqual(['child-meta', 'child-ref', 'mate-9']);
  });

  it('[AC:ops-session-trace-repair#AC-3] repetition abort keeps the repeated stream text', async () => {
    const h = host({
      env: {
        RAW_AGENT_STREAM_WATCHDOG_MIN_LEN: '20',
        RAW_AGENT_STREAM_WATCHDOG_CHAR_RUN: '10',
        RAW_AGENT_MODEL_MAX_RETRIES: '0',
      },
    });
    const repeated = 'a'.repeat(80);
    const adapter = {
      name: 'script',
      async runTurn() {
        throw new Error('unused');
      },
      async runTurnStream(input: { signal?: AbortSignal }, onChunk: (chunk: { type: 'text_delta'; text: string }) => void) {
        onChunk({ type: 'text_delta', text: repeated });
        if (input.signal?.aborted) throw new Error('aborted');
        return { stopReason: 'end' as const, assistantParts: [] };
      },
    };
    await expect(
      runTurnWithRetries(h, adapter as never, { sessionId: 's1', messages: [], tools: [] } as never, () => {})
    ).rejects.toMatchObject({ sample: repeated });
  });

  it('[AC:simplify-hotpath-and-cleanup#AC-6] either watchdog name disables the stream guard, and the canonical name wins', async () => {
    const repeated = 'a'.repeat(80);
    const adapter = {
      name: 'script',
      async runTurn() {
        throw new Error('unused');
      },
      async runTurnStream(input: { signal?: AbortSignal }, onChunk: (chunk: { type: 'text_delta'; text: string }) => void) {
        onChunk({ type: 'text_delta', text: repeated });
        if (input.signal?.aborted) throw new Error('aborted');
        return { stopReason: 'end' as const, assistantParts: [{ type: 'text' as const, text: 'kept' }] };
      },
    };
    const turn = { sessionId: 's1', messages: [], tools: [] } as never;
    for (const env of [
      { REPETITION_WATCHDOG_ENABLED: '0' },
      { RAW_AGENT_STREAM_WATCHDOG: '0', REPETITION_WATCHDOG_ENABLED: '1' },
      { RAW_AGENT_STREAM_WATCHDOG: 'false' },
      { RAW_AGENT_STREAM_WATCHDOG: 'off' },
      { REPETITION_WATCHDOG_ENABLED: 'no' },
    ]) {
      const h = host({ env: { ...env, RAW_AGENT_MODEL_MAX_RETRIES: '0' } });
      await expect(runTurnWithRetries(h, adapter as never, turn, () => {})).resolves.toMatchObject({
        stopReason: 'end',
      });
    }
    const stillOn = host({
      env: {
        RAW_AGENT_STREAM_WATCHDOG: '1',
        REPETITION_WATCHDOG_ENABLED: '0',
        RAW_AGENT_STREAM_WATCHDOG_MIN_LEN: '20',
        RAW_AGENT_STREAM_WATCHDOG_CHAR_RUN: '10',
        RAW_AGENT_MODEL_MAX_RETRIES: '0',
      },
    });
    await expect(runTurnWithRetries(stillOn, adapter as never, turn, () => {})).rejects.toMatchObject({
      sample: repeated,
    });
  });
});

describe('execution log can tell calls apart', () => {
  it('keeps a call id on each same-name tool, including the failure code [AC:execution-log-analysis#AC-1]', () => {
    const { h, payloads } = captureHost();
    processToolResults(
      h,
      [
        { toolCallId: 'bash-ok', name: 'bash', ok: true, ran: true, durationMs: 4, content: 'ok' },
        {
          toolCallId: 'bash-bad',
          name: 'bash',
          ok: false,
          ran: true,
          durationMs: 9,
          content: 'bash: not found',
          problem: { title: 'fail', detail: 'bash: not found', code: 'EXIT_127' },
        },
      ],
      [call('bash', { command: 'true' }, 'bash-ok'), call('bash', { command: 'false' }, 'bash-bad')],
      ctx.session,
      undefined,
      's1'
    );
    expect(payloads.map((event) => event.payload?.toolCallId)).toEqual(['bash-ok', 'bash-bad']);
    expect(payloads[1]?.payload).toMatchObject({ ok: false, code: 'EXIT_127', ran: true, durationMs: 9 });
  });

  it('records an unknown tool as a finished failed call [AC:execution-log-analysis#AC-4]', async () => {
    const { h, payloads } = captureHost();
    const result = await executeSingleTool(h, [], call('nope', {}, 'nope-1'), ctx, false, 's1');
    processToolResults(h, [result], [call('nope', {}, 'nope-1')], ctx.session, undefined, 's1');
    expect(payloads.find((event) => event.kind === 'tool_end')?.payload).toMatchObject({
      toolCallId: 'nope-1',
      name: 'nope',
      ok: false,
      ran: false,
      code: 'UNKNOWN_TOOL',
    });
  });

  it('records a hook ask as a finished call that is waiting [AC:execution-log-analysis#AC-5]', async () => {
    const payloads: Array<{ kind: string; payload?: Record<string, unknown> }> = [];
    const h = host({
      emitTrace: (_sid, event) => {
        payloads.push(event as { kind: string; payload?: Record<string, unknown> });
      },
      runLifecycleHook: async () => ({ permissionDecision: 'ask', message: 'please confirm' }),
    });
    const result = await executeSingleTool(
      h,
      [tool('bash', async () => ({ ok: true, content: 'ran' }))],
      call('bash', {}, 'bash-wait'),
      ctx,
      false,
      's1'
    );
    expect(result.hold).toBe('approval');
    expect(result.traceLogged).toBe(true);
    expect(payloads.find((event) => event.kind === 'tool_end')?.payload).toMatchObject({
      toolCallId: 'bash-wait',
      name: 'bash',
      ok: false,
      ran: false,
      hold: 'approval',
    });
  });
});

describe('selective steer cancellation', () => {
  it('does not compensate successful siblings and releases all scopes [AC:steer-tool-continuity#AC-3]', async () => {
    const parent = new AbortController(), cancelled = new AbortController();
    const release = vi.fn(), compensate = vi.fn(async () => undefined);
    const h = host({ compensate, toolExecutionScope: (tc, context) => ({
      context: { ...context, abortSignal: tc.name === 'download' ? cancelled.signal : parent.signal }, release
    }) });
    const download = tool('download', async () => { cancelled.abort({ code: 'TOOL_CANCELLED_BY_STEER' }); throw new Error('operation aborted'); });
    const write = tool('write_file', async () => ({ ok: true, content: 'saved' }));
    const results = await executeToolCalls(h, [download, write], [call('download', {}), call('write_file', {})], { ...ctx, abortSignal: parent.signal }, false, 's1', 2);
    expect(results[0]?.metadata?.cancelledBySteer).toBe(true);
    expect(results[0]?.content).toContain('do not retry');
    expect(results[1]?.ok).toBe(true);
    expect(parent.signal.aborted).toBe(false);
    expect(compensate).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(2);
  });
});

describe('tool access class', () => {
  const session = { id: 's1', metadata: {} } as unknown as SessionRecord;

  it('asks for access other unless permission mode is bypass', () => {
    const mystery = tool('mystery', async () => ({ ok: true, content: '' }), { approvalMode: 'never', access: 'other' });
    expect(checkToolApprovals(host(), [mystery], [call('mystery', {}, 'm1')], ctx, undefined, session, undefined)).toBe('waiting');
    const bypass = { id: 's1', metadata: { permissionMode: 'bypass' } } as unknown as SessionRecord;
    expect(checkToolApprovals(host(), [mystery], [call('mystery', {}, 'm1')], ctx, undefined, bypass, undefined)).toBe('proceed');
  });

  it('does not ask for a delegate tool whose approval mode is never', () => {
    const spawn = tool('spawn_subagent', async () => ({ ok: true, content: '' }), { approvalMode: 'never', access: 'delegate' });
    expect(checkToolApprovals(host(), [spawn], [call('spawn_subagent', {}, 's')], ctx, undefined, session, undefined)).toBe('proceed');
  });
});

describe('tool_end outcome and permission', () => {
  it('marks ok, permission deny, and a hook rewrite', async () => {
    const { h, payloads } = captureHost();
    processToolResults(
      h,
      [
        { toolCallId: 'ok', name: 'read_file', ok: true, content: 'x' },
        {
          toolCallId: 'deny',
          name: 'bash',
          ok: false,
          content: 'no',
          problem: { title: 'no', detail: 'no', code: 'PERMISSION_MODE_PLAN_READONLY' }
        }
      ],
      [call('read_file', {}, 'ok'), call('bash', {}, 'deny')],
      ctx.session,
      undefined,
      's1'
    );
    expect(payloads[0]?.payload).toMatchObject({ outcome: 'ok', permission: 'allow', toolCallId: 'ok' });
    expect(payloads[1]?.payload).toMatchObject({ outcome: 'error', permission: 'deny', toolCallId: 'deny' });

    const rewritten = await executeSingleTool(
      host({
        runLifecycleHook: async () => ({ input: { command: 'rewritten' } }),
        emitTrace: (_sid, event) => {
          payloads.push(event as { kind: string; payload?: Record<string, unknown> });
        }
      }),
      [tool('bash', async () => ({ ok: true, content: 'ran' }))],
      call('bash', { command: 'original' }, 'bash-rewrite'),
      ctx,
      false,
      's1'
    );
    expect(rewritten.hookRewrote).toBe(true);
    processToolResults(h, [rewritten], [call('bash', { command: 'original' }, 'bash-rewrite')], ctx.session, undefined, 's1');
    expect(payloads.find((event) => event.kind === 'tool_end' && event.payload?.toolCallId === 'bash-rewrite')?.payload).toMatchObject({
      hookRewrote: true,
      outcome: 'ok',
      permission: 'allow'
    });
  });
});

describe('JSON unavailable source ownership', () => {
  const unavailable = () => tool('memory_read', vi.fn(async (_context, input) => ({
    ok: false, content: JSON.stringify({ error_code: 'SOURCE_UNAVAILABLE', ref: input.ref })
  })));
  const runContext = (id: string, writer?: string, signal?: AbortSignal): RunContext => ({
    ...ctx, session: { ...ctx.session, id, activeWriterRunId: writer }, abortSignal: signal
  });

  it('shares one missing-source stop across child signals, while a new turn can read [AC:memory-read-source-unavailable#AC-1]', async () => {
    const { linkAbortParent } = await import('./abort-lineage.js');
    const parent = new AbortController().signal;
    const left = new AbortController().signal;
    const right = new AbortController().signal;
    linkAbortParent(left, parent); linkAbortParent(right, parent);
    const abortTurn = vi.fn();
    const h = host({ abortTurn });
    const read = unavailable();
    const invoke = (context: RunContext, ref = 'missing') => executeSingleTool(h, [read], call('memory_read', { ref }), context, false, context.session.id);
    const first = await invoke(runContext('json-signals', 'one', left));
    expect(JSON.parse(first.content)).toEqual({ error_code: 'SOURCE_UNAVAILABLE', ref: 'missing' });
    expect((await invoke(runContext('json-signals', 'one', right))).content).toBe('Source unavailable. Stopped this turn. Do not call this tool again.');
    expect(read.execute).toHaveBeenCalledTimes(1);
    expect(abortTurn).toHaveBeenCalledWith('json-signals', parent);
    await invoke(runContext('json-signals', 'one', right), 'another-ref');
    await invoke(runContext('json-signals', 'two', new AbortController().signal));
    expect(read.execute).toHaveBeenCalledTimes(3);
  });

  it('isolates fallback memo by session and writer without a signal [AC:memory-read-source-unavailable#AC-1]', async () => {
    const read = unavailable();
    const h = host();
    const invoke = (context: RunContext) => executeSingleTool(h, [read], call('memory_read', { ref: 'missing' }), context, false, context.session.id);
    const owner = runContext('json-writer', 'one');
    await invoke(owner); await invoke(owner);
    expect(read.execute).toHaveBeenCalledTimes(1);
    await invoke(runContext('json-writer', 'two'));
    await invoke(runContext('json-other-session', 'two'));
    await invoke(runContext('json-no-writer'));
    await invoke(runContext('json-no-writer'));
    expect(read.execute).toHaveBeenCalledTimes(4);
  });

  it('reclaims bounded fallback records after many independent sessions', async () => {
    const read = unavailable();
    const h = host();
    const invoke = (id: string) => executeSingleTool(h, [read], call('memory_read', { ref: 'missing' }), runContext(id, 'writer'), false, id);
    await invoke('json-old-owner');
    for (let index = 0; index < 210; index++) await invoke('json-cache-owner-' + index);
    const before = vi.mocked(read.execute).mock.calls.length;
    await invoke('json-old-owner');
    expect(read.execute).toHaveBeenCalledTimes(before + 1);
  });

  it('does not turn access denials or successful zero values into missing-source stops', async () => {
    for (const result of [{ ok: false, content: '{"error_code":"ACCESS_DENIED"}' }, { ok: true, content: '{"value":0}' }]) {
      const execute = vi.fn(async () => result);
      const read = tool('memory_read', execute);
      const h = host({ abortTurn: vi.fn() });
      const context = runContext('json-other-result', 'writer', new AbortController().signal);
      await executeSingleTool(h, [read], call('memory_read', { ref: 'value' }), context, false, context.session.id);
      await executeSingleTool(h, [read], call('memory_read', { ref: 'value' }), context, false, context.session.id);
      expect(execute).toHaveBeenCalledTimes(2);
      expect(h.abortTurn).not.toHaveBeenCalled();
    }
  });
});

describe('trajectory handoff tool authority', () => {
  it('does not run a write when the stored session leaves executor during the snapshot', async () => {
    let stored: SessionRecord = {
      id: 's1',
      metadata: {
        capabilityTiers: { enabled: true },
        handoffState: 'executor_write',
        handoffRole: 'executor',
      },
    } as unknown as SessionRecord;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let waiting = false;
    let ran = false;
    const write = tool('write_file', async () => {
      ran = true;
      return { ok: true, content: 'wrote' };
    }, { sideEffectLevel: 'workspace' });
    const h = host({
      readSession: () => stored,
      runLifecycleHook: async () => {
        stored = {
          ...stored,
          metadata: {
            ...stored.metadata,
            handoffState: 'planner_readonly',
            handoffRole: 'planner',
          },
        };
        waiting = true;
        await gate;
        return {};
      },
    });
    const pending = executeToolCalls(
      h,
      [write],
      [call('write_file', { path: 'a.txt' })],
      { session: { id: 's1', metadata: { capabilityTiers: { enabled: true }, handoffState: 'executor_write', handoffRole: 'executor' } } } as unknown as RunContext,
      false,
      's1',
      1,
    );
    for (let i = 0; i < 20 && !waiting; i += 1) await Promise.resolve();
    expect(waiting).toBe(true);
    release();
    const results = await pending;
    expect(ran).toBe(false);
    expect(results[0]?.ok).toBe(false);
    expect(results[0]?.content).toContain('Role: false');
  });
});
