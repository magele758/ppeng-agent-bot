import { afterEach, describe, expect, it, vi } from 'vitest';
import { stripAutoReviewFlags } from '../approval/auto-review.js';
import { OpenAICompatibleAdapter } from '../model/model-adapters.js';
import { parseModelToolArguments } from '../model/parse-tool-arguments.js';
import { runPtcCell } from '../ptc/isolate.js';
import { checkToolApprovals, type ToolLoopHost } from '../runtime/tool-loop.js';
import type { ApprovalRecord, ModelTurnInput, RunContext, SessionRecord, ToolCallPart, ToolContract } from '../types.js';
import {
  boundJsonDepth,
  MAX_SAFE_DEPTH,
  normalizeBoundedValue,
  safeCanonicalJson,
  safeJsonStringify,
} from './safe-json.js';

function nestedArrays(depth: number, leaf: unknown = 1): unknown {
  let value = leaf;
  for (let i = 0; i < depth; i += 1) value = [value];
  return value;
}

function nestedArrayJson(depth: number): string {
  return `${'['.repeat(depth)}1${']'.repeat(depth)}`;
}

function withProtoOwnProperty(value: unknown): Record<string, unknown> {
  const input: Record<string, unknown> = { command: 'ls' };
  Object.defineProperty(input, '__proto__', {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return input;
}

function approvalHost(): ToolLoopHost & { approvals: ApprovalRecord[] } {
  const approvals: ApprovalRecord[] = [];
  return {
    approvals,
    env: {},
    appendMessage: () => undefined,
    listApprovals: () => approvals,
    createApproval: (input) => {
      const pending = approvals.find(
        (row) =>
          row.status === 'pending' &&
          row.sessionId === input.sessionId &&
          Boolean(row.idempotencyKey) &&
          row.idempotencyKey === input.idempotencyKey
      );
      if (pending) return pending;
      const row = {
        id: `ap-${approvals.length + 1}`,
        sessionId: input.sessionId,
        toolName: input.toolName,
        status: 'pending' as const,
        reason: input.reason,
        args: input.args ?? {},
        idempotencyKey: input.idempotencyKey,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as ApprovalRecord;
      approvals.push(row);
      return row;
    },
    deleteApproval: () => undefined,
    getTask: () => undefined,
    updateTask: () => undefined,
    emitTrace: () => undefined,
  };
}

const alwaysTool: ToolContract<Record<string, unknown>> = {
  name: 'write_file',
  description: 'write_file',
  inputSchema: { type: 'object' },
  approvalMode: 'always',
  sideEffectLevel: 'workspace',
  execute: async () => ({ ok: true, content: 'ran' }),
};

const approvalCtx = { session: { id: 's1', metadata: {} } } as unknown as RunContext;
const approvalSession = { id: 's1', metadata: {} } as unknown as SessionRecord;

function approvalCall(input: Record<string, unknown>, id: string): ToolCallPart {
  return { type: 'tool_call', toolCallId: id, name: 'write_file', input };
}

function adapter(): OpenAICompatibleAdapter {
  return new OpenAICompatibleAdapter({
    model: 'text',
    baseUrl: 'https://example.test/v1',
    apiKey: 'test',
    useJsonMode: false,
  });
}

function responsesAdapter(): OpenAICompatibleAdapter {
  return new OpenAICompatibleAdapter({
    model: 'text',
    baseUrl: 'https://example.test/v1',
    apiKey: 'test',
    useJsonMode: false,
    httpKind: 'responses',
  });
}

function userTurn(): ModelTurnInput {
  return {
    agent: { id: 'a', name: 'A', role: 'test', instructions: '', capabilities: [] },
    systemPrompt: 'STABLE',
    tools: [],
    messages: [
      {
        id: '1',
        sessionId: 's',
        role: 'user',
        createdAt: '2026-01-01T00:00:00Z',
        parts: [{ type: 'text', text: 'go' }],
      },
    ],
  };
}

/** postJson reads text() then JSON.parse. json() returns the already-parsed body so the mock never serializes the deep object. */
function stubParsedJsonFetch(parsedBody: unknown, bodyText: string): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => parsedBody,
      text: async () => bodyText,
    }))
  );
}

function turnWithToolInput(input: unknown): ModelTurnInput {
  return {
    agent: { id: 'a', name: 'A', role: 'test', instructions: '', capabilities: [] },
    systemPrompt: 'STABLE',
    tools: [],
    messages: [
      {
        id: '1',
        sessionId: 's',
        role: 'assistant',
        createdAt: '2026-01-01T00:00:00Z',
        parts: [{ type: 'tool_call', toolCallId: 'c1', name: 'bash', input: input as Record<string, unknown> }],
      },
    ],
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('safe-json serialization bounds [AC:semantic-tool-repeat-guard#AC-5]', () => {
  it('canonicalizes 6000-nested arrays, cycles, BigInt, and __proto__ without throwing [AC:semantic-tool-repeat-guard#AC-5]', () => {
    const deep = nestedArrays(6000);
    expect(() => safeCanonicalJson(deep)).not.toThrow();
    expect(safeCanonicalJson(deep)).toContain('[MaxDepth]');
    expect(() => JSON.stringify(boundJsonDepth(deep))).not.toThrow();
    expect(() => structuredClone(boundJsonDepth(deep))).not.toThrow();

    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect(() => safeCanonicalJson(cyclic)).not.toThrow();
    expect(safeCanonicalJson(cyclic)).toContain('[Circular]');

    expect(() => safeJsonStringify({ n: 1n })).not.toThrow();
    expect(safeCanonicalJson({ n: 1n })).toContain('[BigInt:1]');

    const proto = withProtoOwnProperty({ polluted: true });
    const canonical = safeCanonicalJson(proto);
    expect(canonical).toContain('"__proto__"');
    expect(canonical).toContain('polluted');
    const normalized = normalizeBoundedValue(proto) as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(normalized, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(normalized, '__proto__')?.value).toEqual({ polluted: true });

    expect(safeCanonicalJson({ b: 2, a: 1 })).toBe(safeCanonicalJson({ a: 1, b: 2 }));
    expect(safeCanonicalJson(undefined)).toBe('null');
    expect(MAX_SAFE_DEPTH).toBe(32);
  });

  it('parseModelToolArguments bounds 6000-nested JSON before stringify or clone [AC:semantic-tool-repeat-guard#AC-5]', () => {
    const parsed = parseModelToolArguments(nestedArrayJson(6000));
    expect(() => JSON.stringify(parsed)).not.toThrow();
    expect(() => structuredClone(parsed)).not.toThrow();
    expect(JSON.stringify(parsed)).toContain('[MaxDepth]');

    const repaired = parseModelToolArguments(`{a:${nestedArrayJson(6000)},}`);
    expect(() => JSON.stringify(repaired)).not.toThrow();
    expect(JSON.stringify(repaired)).toContain('[MaxDepth]');
  });

  it('canonicalJson replay never throws on deep, cyclic, or undefined tool args [AC:semantic-tool-repeat-guard#AC-5]', async () => {
    const sent: Array<{ messages: Array<{ tool_calls?: Array<{ function: { arguments: string } }> }> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init: { body: string }) => {
        sent.push(JSON.parse(init.body));
        return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
      })
    );

    await expect(adapter().runTurn(turnWithToolInput(undefined))).resolves.toMatchObject({ stopReason: 'end' });
    expect(sent[0]?.messages.find((m) => m.tool_calls)?.tool_calls?.[0]?.function.arguments).toBe('{}');

    const cyclic: Record<string, unknown> = { command: 'ls' };
    cyclic.self = cyclic;
    await expect(adapter().runTurn(turnWithToolInput(cyclic))).resolves.toMatchObject({ stopReason: 'end' });
    await expect(adapter().runTurn(turnWithToolInput({ nest: nestedArrays(6000) }))).resolves.toMatchObject({
      stopReason: 'end',
    });
    const deepArgs = sent[2]?.messages.find((m) => m.tool_calls)?.tool_calls?.[0]?.function.arguments ?? '';
    expect(deepArgs).toContain('[MaxDepth]');
    expect(() => JSON.parse(deepArgs)).not.toThrow();
  });

  it('Responses runTurn bounds object-valued 6000-nested arguments without RangeError [AC:semantic-tool-repeat-guard#AC-5]', async () => {
    const deep = nestedArrays(6000);
    const parsedBody = {
      status: 'completed',
      output: [
        {
          type: 'function_call',
          id: 'fc1',
          call_id: 'c1',
          name: 'bash',
          arguments: deep,
        },
      ],
    };
    const bodyText = `{"status":"completed","output":[{"type":"function_call","id":"fc1","call_id":"c1","name":"bash","arguments":${nestedArrayJson(6000)}}]}`;
    stubParsedJsonFetch(parsedBody, bodyText);

    const result = await responsesAdapter().runTurn(userTurn());
    const call = result.assistantParts.find((part): part is ToolCallPart => part.type === 'tool_call');
    expect(result.stopReason).toBe('tool_use');
    expect(call?.name).toBe('bash');
    expect(call?.toolCallId).toBe('c1');
    expect(() => JSON.stringify(call?.input)).not.toThrow();
    expect(JSON.stringify(call?.input)).toContain('[MaxDepth]');
  });
});

describe('approval hash and prototype-safe flag stripping [AC:semantic-tool-repeat-guard#AC-5]', () => {
  it('stableJsonHash is key-order independent and survives circular or BigInt input [AC:semantic-tool-repeat-guard#AC-5]', () => {
    const host = approvalHost();
    const first = checkToolApprovals(
      host,
      [alwaysTool],
      [approvalCall({ a: 1, b: 2 }, 'c1')],
      approvalCtx,
      undefined,
      approvalSession,
      undefined
    );
    expect(first).toBe('waiting');
    expect(host.approvals).toHaveLength(1);
    const key = host.approvals[0]?.idempotencyKey;
    expect(key).toBeTruthy();

    const second = checkToolApprovals(
      host,
      [alwaysTool],
      [approvalCall({ b: 2, a: 1 }, 'c2')],
      approvalCtx,
      undefined,
      approvalSession,
      undefined
    );
    expect(second).toBe('waiting');
    expect(host.approvals).toHaveLength(1);
    expect(host.approvals[0]?.idempotencyKey).toBe(key);

    const cyclic: Record<string, unknown> = { path: 'a.ts' };
    cyclic.self = cyclic;
    expect(() =>
      checkToolApprovals(host, [alwaysTool], [approvalCall(cyclic, 'c3')], approvalCtx, undefined, approvalSession, undefined)
    ).not.toThrow();

    const withBigInt = { n: 1n } as unknown as Record<string, unknown>;
    expect(() =>
      checkToolApprovals(
        host,
        [alwaysTool],
        [approvalCall(withBigInt, 'c4')],
        approvalCtx,
        undefined,
        approvalSession,
        undefined
      )
    ).not.toThrow();
  });

  it('stripAutoReviewFlags keeps __proto__ as an own property without mutating Object.prototype [AC:semantic-tool-repeat-guard#AC-5]', () => {
    const input = withProtoOwnProperty({ polluted: true });
    const out = stripAutoReviewFlags(input);
    expect((Object.prototype as { polluted?: unknown }).polluted).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(out, '__proto__')?.value).toEqual({ polluted: true });
    expect(out.command).toBe('ls');
    expect(Object.getPrototypeOf(out) === null || Object.getPrototypeOf(out) === Object.prototype).toBe(true);
  });
});

describe('PTC sandboxValue DAG and depth safety [AC:semantic-tool-repeat-guard#AC-5]', () => {
  it('does not mark DAG shared references as circular and bounds deep nesting [AC:semantic-tool-repeat-guard#AC-5]', async () => {
    const shared = { n: 1 };
    const dag = await runPtcCell('const p = await pair();\nreturn p[0].n + p[1].n;', {
      hooks: { pair: () => [shared, shared] },
    });
    expect(dag.value).toBe(2);

    const cyclic: { n: number; self?: unknown } = { n: 1 };
    cyclic.self = cyclic;
    const cycle = await runPtcCell('const v = await cyc();\nreturn v.self;', {
      hooks: { cyc: () => cyclic },
    });
    expect(cycle.value).toBe('[Circular]');

    await expect(
      runPtcCell('await deep()', { hooks: { deep: () => nestedArrays(6000) } })
    ).resolves.toMatchObject({ logs: [] });
    const bounded = await runPtcCell(
      `
      let v = await deep();
      let depth = 0;
      while (Array.isArray(v)) { v = v[0]; depth += 1; }
      ({ depth, leaf: v })
      `,
      { hooks: { deep: () => nestedArrays(6000) } }
    );
    expect(bounded.value).toEqual({ depth: 64, leaf: '[MaxDepth]' });
  });

  it('forwards sandbox copy failures to reject instead of crashing the host [AC:semantic-tool-repeat-guard#AC-5]', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const throwing = {};
      Object.defineProperty(throwing, 'x', {
        enumerable: true,
        get() {
          throw new Error('sandbox-copy-failed');
        },
      });
      await expect(runPtcCell('await boom()', { hooks: { boom: () => throwing } })).rejects.toMatchObject({
        code: 'runtime',
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
