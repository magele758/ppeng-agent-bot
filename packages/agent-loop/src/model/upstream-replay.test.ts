import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { ModelAdapter } from '../types.js';
import { RepetitionLoopAbortError } from '../streaming/repetition-watchdog.js';
import { runTurnWithRetries, type ToolLoopHost } from '../runtime/tool-loop.js';
import {
  chunkGate,
  cutAfter,
  extractLastUserText,
  extractOfferedToolNames,
  extractSystemPrompt,
  httpStatus,
  loadReplayFixtures,
  loopingReply,
  noTerminal,
  replayApiKey,
  replayFixture,
  replayMismatches,
  replayTurnInput,
  runReplayTurn,
  sseResponse,
  startReplayServer,
  streamError,
  type LoopingFormat,
  type ReplayEvent,
  type ReplayFixture,
  type ReplayOutcome,
  type ReplayProvider,
  type ReplayResponse
} from '../testing/upstream-replay.js';
import { AnthropicMessagesAdapter, OpenAiChatAdapter, OpenAiResponsesAdapter } from './model-adapters.js';
import { splitCumulativePromptTokens } from './usage.js';

const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), '../testing/upstream-fixtures');
const fixtures = loadReplayFixtures(FIXTURE_DIR);

const makers: Record<ReplayProvider, (baseUrl: string) => ModelAdapter> = {
  'openai-chat': (baseUrl) =>
    new OpenAiChatAdapter({ apiKey: replayApiKey(), baseUrl, model: 'replay-model', useJsonMode: false }),
  'openai-responses': (baseUrl) =>
    new OpenAiResponsesAdapter({ apiKey: replayApiKey(), baseUrl, model: 'replay-model', useJsonMode: false }),
  anthropic: (baseUrl) => new AnthropicMessagesAdapter({ apiKey: replayApiKey(), baseUrl, model: 'replay-model' })
};

function streamedText(outcome: ReplayOutcome): string {
  return outcome.chunks.map((c) => (c.type === 'text_delta' ? c.text : '')).join('');
}

function resultText(outcome: ReplayOutcome): string {
  return (outcome.result?.assistantParts ?? []).map((p) => (p.type === 'text' ? p.text : '')).join('');
}

function fixture(name: string): ReplayFixture {
  const found = fixtures.find((f) => f.name === name);
  if (!found) throw new Error(`missing fixture ${name}`);
  return found;
}

const retryHost = { env: {} } as unknown as ToolLoopHost;

async function until(pred: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function chatDelta(text: string): ReplayEvent {
  return { data: { choices: [{ index: 0, delta: { content: text }, finish_reason: null }] } };
}

function abortFrames(provider: ReplayProvider): ReplayEvent[] {
  if (provider === 'openai-responses') {
    const delta = (text: string): ReplayEvent => ({
      event: 'response.output_text.delta',
      data: { type: 'response.output_text.delta', delta: text }
    });
    return [delta('FIRST'), delta('SECOND')];
  }
  if (provider === 'anthropic') {
    const delta = (text: string): ReplayEvent => ({
      event: 'content_block_delta',
      data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }
    });
    return [delta('FIRST'), delta('SECOND')];
  }
  return [chatDelta('FIRST'), chatDelta('SECOND')];
}

function heldAbortResponse(provider: ReplayProvider, gate: ReturnType<typeof chunkGate>): ReplayResponse {
  const events = abortFrames(provider);
  return provider === 'anthropic'
    ? sseResponse(events, { end: 'hang', eventGates: { 1: gate } })
    : sseResponse(events, { end: 'hang', gates: { 1: gate } });
}

describe('upstream replay: @ppeng/agent-loop adapters', () => {
  it('loads every recorded scenario', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(30);
    expect(new Set(fixtures.map((f) => f.provider))).toEqual(new Set(['openai-chat', 'openai-responses', 'anthropic']));
  });

  it.each(fixtures.map((f) => [f.name, f] as const))('%s', async (_name, fx) => {
    const outcome = await replayFixture(fx, makers[fx.provider]);
    const mismatches = replayMismatches(outcome, fx.expect);
    expect(mismatches, mismatches.join('\n')).toEqual([]);
  });

  it.each(['chat-stream-length-truncated', 'anthropic-stream-max-tokens', 'responses-stream-incomplete'])(
    '%s: an output-capped reply keeps its text and is flagged truncated [AC:upstream-resilience#AC-1]',
    async (name) => {
      const fx = fixture(name);
      const outcome = await replayFixture(fx, makers[fx.provider]);
      expect(outcome.error).toBeUndefined();
      expect(outcome.result?.truncated).toBe(true);
      expect(resultText(outcome)).toBe(fx.expect.text);
    }
  );

  it.each([
    'chat-stream-connection-reset',
    'chat-stream-premature-eof',
    'anthropic-stream-premature-eof',
    'responses-stream-no-terminal-event'
  ])('%s: a cut-off stream is an error, and the streamed part stays visible [AC:upstream-resilience#AC-2]', async (name) => {
    const fx = fixture(name);
    const outcome = await replayFixture(fx, makers[fx.provider]);
    expect(outcome.result).toBeUndefined();
    expect(outcome.error).toBeDefined();
    expect(streamedText(outcome)).toBe(fx.expect.streamText);
  });

  it.each(['chat-stream-stall-timeout', 'responses-stream-stall-timeout'])(
    '%s: a stalled upstream ends the turn with a timeout, keeping streamed text [AC:upstream-resilience#AC-5]',
    async (name) => {
      const fx = fixture(name);
      const outcome = await replayFixture(fx, makers[fx.provider]);
      expect(outcome.result).toBeUndefined();
      expect(outcome.error?.message).toMatch(/timeout|aborted/i);
      expect(streamedText(outcome)).toBe(fx.expect.streamText);
    }
  );

  it('sends provider credentials the way each API expects', async () => {
    const chat = await replayFixture(fixture('chat-stream-text'), makers['openai-chat']);
    expect(chat.requests[0]?.headers.authorization).toBe(`Bearer ${replayApiKey()}`);
    const anth = await replayFixture(fixture('anthropic-stream-text'), makers.anthropic);
    expect(anth.requests[0]?.headers['x-api-key']).toBe(replayApiKey());
    expect(anth.requests[0]?.headers['anthropic-version']).toBe('2023-06-01');
  });

  it('cumulative prompt-token gateway: raw figures per turn, split into per-turn shares', async () => {
    const fx = fixture('chat-stream-cumulative-prompt-gateway');
    const server = await startReplayServer(fx.responses);
    try {
      const adapter = makers['openai-chat'](server.baseUrl);
      const first = await runReplayTurn(adapter, fx, server);
      const second = await runReplayTurn(adapter, fx, server);
      expect(first.result?.usage?.inputTokens).toBe(30000);
      expect(second.result?.usage?.inputTokens).toBe(63000);
      const t1 = splitCumulativePromptTokens(first.result!.usage!.inputTokens, undefined);
      const t2 = splitCumulativePromptTokens(second.result!.usage!.inputTokens, t1.cumulativeInputTokens);
      expect(t2).toEqual({ turnInputTokens: 33000, cumulativeInputTokens: 63000, treatedAsCumulative: true });
    } finally {
      await server.close();
    }
  });

  it.each([
    ['openai-chat', { data: { error: { message: 'The server had an error', type: 'server_error' } } }],
    ['openai-responses', { event: 'error', data: { type: 'error', code: 'server_error', message: 'boom' } }],
    ['anthropic', { event: 'error', data: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } } }]
  ] as const)(
    '%s: a mid-stream error releases the upstream connection [AC:upstream-resilience#AC-2] [AC:upstream-replay-gates-faults#AC-7]',
    async (provider, errorEvent) => {
      const gate = chunkGate();
      const script = streamError([], errorEvent, { end: 'hang', gates: { 1: gate } });
      script.events = [...(script.events ?? []), { raw: ': held\n\n' }];
      const server = await startReplayServer([script]);
      try {
        const outcome = await runReplayTurn(makers[provider](server.baseUrl), { mode: 'stream' }, server, replayTurnInput());
        expect(outcome.error?.name).toBe('UpstreamStreamError');
        await until(() => server.abandoned() === 1, 'abandoned connection');
        expect(gate.isOpen()).toBe(false);
      } finally {
        gate.open();
        await server.close();
      }
    }
  );

  it.each(['openai-chat', 'openai-responses', 'anthropic'] as const)(
    '%s: aborting the turn cancels the upstream request [AC:upstream-resilience#AC-6] [AC:upstream-replay-gates-faults#AC-1]',
    async (provider) => {
      const gate = chunkGate();
      const server = await startReplayServer([heldAbortResponse(provider, gate)]);
      try {
        const ac = new AbortController();
        let sawFirst: () => void = () => undefined;
        const first = new Promise<void>((resolve) => {
          sawFirst = resolve;
        });
        const adapter = makers[provider](server.baseUrl);
        if (!adapter.runTurnStream) throw new Error(`missing runTurnStream for ${provider}`);
        const pending = adapter.runTurnStream(replayTurnInput(ac.signal), (chunk) => {
          if (chunk.type === 'text_delta' && chunk.text.includes('FIRST')) sawFirst();
        });
        await first;
        ac.abort();
        gate.open();
        const error = await pending.then(
          () => undefined,
          (err: unknown) => err
        );
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).name).toBe('AbortError');
        await until(() => server.abandoned() === 1, 'abandoned connection');
      } finally {
        gate.open();
        await server.close();
      }
    }
  );

  it('httpStatus expands a Retry-After failure across times [AC:upstream-replay-gates-faults#AC-2]', async () => {
    const script = httpStatus(429, { retryAfter: 3, times: 2, body: { error: { message: 'slow down' } } });
    expect(script).toHaveLength(2);
    expect(script[0]?.headers?.['retry-after']).toBe('3');
    expect(script[0]).not.toBe(script[1]);
    const server = await startReplayServer(script);
    try {
      const first = await runReplayTurn(makers['openai-chat'](server.baseUrl), { mode: 'json' }, server);
      const second = await runReplayTurn(makers['openai-chat'](server.baseUrl), { mode: 'json' }, server);
      expect(first.error).toMatchObject({ name: 'UpstreamHttpError', status: 429, retryAfterMs: 3_000 });
      expect(second.error).toMatchObject({ name: 'UpstreamHttpError', status: 429, retryAfterMs: 3_000 });
      expect(server.requests).toHaveLength(2);
    } finally {
      await server.close();
    }
  });

  it('cutAfter resets the socket after the scripted frames [AC:upstream-replay-gates-faults#AC-2]', async () => {
    const server = await startReplayServer([cutAfter([chatDelta('Starting'), chatDelta(' the answer')])]);
    try {
      const outcome = await runReplayTurn(makers['openai-chat'](server.baseUrl), { mode: 'stream' }, server);
      expect(outcome.result).toBeUndefined();
      expect(outcome.error?.message).toMatch(/terminated|socket|closed|reset/i);
      expect(streamedText(outcome)).toBe('Starting the answer');
    } finally {
      await server.close();
    }
  });

  it('noTerminal ends a responses stream without a completion event [AC:upstream-replay-gates-faults#AC-2]', async () => {
    const server = await startReplayServer([
      noTerminal([
        {
          event: 'response.output_text.delta',
          data: { type: 'response.output_text.delta', delta: 'Dangling' }
        }
      ])
    ]);
    try {
      const outcome = await runReplayTurn(makers['openai-responses'](server.baseUrl), { mode: 'stream' }, server);
      expect(outcome.result).toBeUndefined();
      expect(outcome.error?.message).toMatch(/stream ended before/i);
      expect(streamedText(outcome)).toBe('Dangling');
    } finally {
      await server.close();
    }
  });

  it.each(['chat', 'responses', 'anthropic'] as const)(
    'loopingReply (%s) aborts a real HTTP stream through RepetitionStreamGuard [AC:upstream-replay-gates-faults#AC-2] [AC:upstream-replay-gates-faults#AC-6]',
    async (format: LoopingFormat) => {
      const provider: ReplayProvider =
        format === 'chat' ? 'openai-chat' : format === 'responses' ? 'openai-responses' : 'anthropic';
      const server = await startReplayServer([loopingReply('覆', { repeat: 160, format })]);
      try {
        const chunks: ReplayOutcome['chunks'] = [];
        const error = await runTurnWithRetries(retryHost, makers[provider](server.baseUrl), replayTurnInput(), (chunk) => {
          chunks.push(chunk);
        }).then(
          () => undefined,
          (err: unknown) => err
        );
        expect(error).toBeInstanceOf(RepetitionLoopAbortError);
        const text = chunks.map((chunk) => (chunk.type === 'text_delta' ? chunk.text : '')).join('');
        expect(text.length).toBeGreaterThan(0);
        expect(text.length).toBeLessThan(160);
        expect(server.requests).toHaveLength(1);
        await until(() => server.abandoned() === 1, 'abandoned loop');
      } finally {
        await server.close();
      }
    }
  );

  it.each(['openai-chat', 'openai-responses', 'anthropic'] as const)(
    '%s: recorded request exposes system, tools, and last user text [AC:upstream-replay-gates-faults#AC-3]',
    async (provider) => {
      const server = await startReplayServer([{ status: 400, json: { error: { message: 'nope' } } }]);
      try {
        await runReplayTurn(makers[provider](server.baseUrl), { mode: 'json' }, server);
        const req = server.requests[0];
        expect(req).toBeDefined();
        expect(extractSystemPrompt(req!)).toContain('You are a replay test agent.');
        expect(extractOfferedToolNames(req!)).toEqual(['read_file']);
        expect(extractLastUserText(req!)).toBe('Run the recorded scenario.');
      } finally {
        await server.close();
      }
    }
  );
});
