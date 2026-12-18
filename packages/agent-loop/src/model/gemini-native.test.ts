import { afterEach, describe, expect, it, vi } from 'vitest';
import { GeminiNativeAdapter, type GeminiNativeAdapterOptions } from './gemini-adapter.js';
import { assertMediaProtocol, mediaContentBlock, MediaInputError } from './media-content.js';
import { UpstreamHttpError } from './upstream-error.js';
import type { MediaPart, MessagePart, ModelTurnInput, SessionMessage, ToolContract } from '../types.js';

const agent = { id: 'a', name: 'A', role: 'test', instructions: '', capabilities: [] as string[] };
const imageData = 'qqqq';
const audioData = 'AQIDBA==';
const videoData = 'BAUGBw==';

const SUPPORTED_MEDIA = [
  ['audio/mpeg', 'audio'],
  ['audio/mp3', 'audio'],
  ['audio/wav', 'audio'],
  ['audio/ogg', 'audio'],
  ['audio/webm', 'audio'],
  ['audio/aac', 'audio'],
  ['audio/flac', 'audio'],
  ['audio/mp4', 'audio'],
  ['audio/m4a', 'audio'],
  ['audio/x-m4a', 'audio'],
  ['audio/aiff', 'audio'],
  ['video/mp4', 'video'],
  ['video/quicktime', 'video'],
  ['video/mov', 'video'],
  ['video/webm', 'video'],
  ['video/mpeg', 'video'],
] as const;

interface CapturedCall {
  url: string;
  method: string;
  headers: Headers;
  body: Record<string, unknown> | undefined;
}

function message(id: string, role: SessionMessage['role'], parts: MessagePart[], key?: string): SessionMessage {
  return { id, sessionId: 's', role, parts, createdAt: '', ...(key ? { key } : {}) };
}

function tool(name: string, inputSchema: Record<string, unknown>): ToolContract {
  return {
    name,
    description: `${name} description`,
    inputSchema,
    approvalMode: 'never',
    sideEffectLevel: 'none',
    execute: async () => ({ ok: true, content: '' }),
  };
}

function turn(messages: SessionMessage[], patch: Partial<ModelTurnInput> = {}): ModelTurnInput {
  return { agent, systemPrompt: 'be brief', tools: [], messages, ...patch };
}

function media(type: 'audio' | 'video' | 'image', mimeType: string, source: MediaPart['source']): MediaPart {
  return { type, assetId: type, mimeType, source };
}

function geminiBody(parts: unknown[], finishReason = 'STOP', usage?: Record<string, number>): Record<string, unknown> {
  return {
    candidates: [{ content: { role: 'model', parts }, finishReason }],
    ...(usage ? { usageMetadata: usage } : {}),
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
}

function installFetch(reply: () => Response): { calls: CapturedCall[]; fetcher: ReturnType<typeof vi.fn> } {
  const calls: CapturedCall[] = [];
  const fetcher = vi.fn(async (url: unknown, init?: RequestInit) => {
    const raw = typeof init?.body === 'string' ? init.body : undefined;
    calls.push({
      url: String(url),
      method: String(init?.method ?? 'GET'),
      headers: new Headers(init?.headers),
      body: raw ? JSON.parse(raw) as Record<string, unknown> : undefined,
    });
    return reply();
  });
  vi.stubGlobal('fetch', fetcher);
  return { calls, fetcher };
}

function sse(events: unknown[]): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
}

describe('GeminiNativeAdapter', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('sends inline image, audio, and video in order without putting the api key in the url [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]', async () => {
    const apiKey = 'gemini-secret-key';
    const model = 'gemini-2.5-flash';
    const options: GeminiNativeAdapterOptions = {
      apiKey,
      model,
      baseUrl: 'https://example.test/v1beta?key=leak',
    };
    const adapter = new GeminiNativeAdapter(options);
    const alphaSchema = { type: 'object', properties: { a: { type: 'number' } } };
    const zetaSchema = { type: 'object', properties: { z: { type: 'string' } } };
    const input = turn(
      [message('u1', 'user', [
        media('image', 'image/png', { type: 'base64', data: imageData }),
        media('audio', 'audio/mpeg', { type: 'url', url: `data:audio/mpeg;base64,${audioData}` }),
        media('video', 'video/mp4', { type: 'url', url: `data:video/mp4;base64,${videoData}` }),
      ])],
      { tools: [tool('zeta', zetaSchema), tool('alpha', alphaSchema)] },
    );
    const before = structuredClone(input.messages);
    const { calls } = installFetch(() => jsonResponse(geminiBody([{ text: 'seen' }])));

    const result = await adapter.runTurn(input);

    expect(adapter.name).toBe('gemini-native');
    expect(adapter.modelName).toBe(model);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.url).toBe(`https://example.test/v1beta/models/${model}:generateContent`);
    expect(calls[0]!.url).not.toContain(apiKey);
    expect(calls[0]!.url).not.toContain('leak');
    expect(calls[0]!.url).not.toMatch(/[?&](?:key|api_key)=/);
    expect(calls[0]!.headers.get('x-goog-api-key')).toBe(apiKey);
    expect(calls[0]!.body).toMatchObject({
      system_instruction: { parts: [{ text: 'be brief' }] },
      contents: [{
        role: 'user',
        parts: [
          { inline_data: { mime_type: 'image/png', data: imageData } },
          { inline_data: { mime_type: 'audio/mpeg', data: audioData } },
          { inline_data: { mime_type: 'video/mp4', data: videoData } },
        ],
      }],
      tools: [{
        functionDeclarations: [
          { name: 'alpha', description: 'alpha description', parameters: alphaSchema },
          { name: 'zeta', description: 'zeta description', parameters: zetaSchema },
        ],
      }],
    });
    expect(calls[0]!.body!.cachedContent).toBeUndefined();
    expect(JSON.stringify(calls[0]!.body)).not.toContain('data:');
    expect(JSON.stringify(calls[0]!.body)).not.toContain(apiKey);
    expect(result.stopReason).toBe('end');
    expect(input.messages).toEqual(before);
  });

  it('sends file_data for a Gemini files url and a gs:// video [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]', async () => {
    const fileUri = 'https://generativelanguage.googleapis.com/v1beta/files/audio-1';
    const gsUri = 'gs://media-bucket/clip.mp4';
    const filePart = media('audio', 'audio/wav', { type: 'url', url: fileUri });
    const gsPart = media('video', 'video/mp4', { type: 'url', url: gsUri });
    await expect(mediaContentBlock(filePart, { protocol: 'gemini' })).resolves.toEqual({
      file_data: { file_uri: fileUri, mime_type: 'audio/wav' },
    });
    await expect(mediaContentBlock(gsPart, { protocol: 'gemini' })).resolves.toEqual({
      file_data: { file_uri: gsUri, mime_type: 'video/mp4' },
    });
    const { calls } = installFetch(() => jsonResponse(geminiBody([{ text: 'filed' }])));
    const adapter = new GeminiNativeAdapter({ apiKey: 'gemini-secret-key', model: 'gemini-2.5-flash' });

    await adapter.runTurn(turn([message('u1', 'user', [filePart, gsPart])]));

    expect(calls[0]!.body).toMatchObject({
      contents: [{
        role: 'user',
        parts: [
          { file_data: { file_uri: fileUri, mime_type: 'audio/wav' } },
          { file_data: { file_uri: gsUri, mime_type: 'video/mp4' } },
        ],
      }],
    });
  });

  it('rejects a non-Gemini https video before fetch and still blocks video on other protocols [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]', async () => {
    const remote = media('video', 'video/mp4', { type: 'url', url: 'https://cdn.example/clip.mp4' });
    const clip = media('audio', 'audio/wav', { type: 'base64', data: audioData });
    const videoMessages = [message('v', 'user', [remote])];
    const audioMessages = [message('a', 'user', [clip])];
    const { fetcher } = installFetch(() => jsonResponse(geminiBody([{ text: 'nope' }])));
    const adapter = new GeminiNativeAdapter({ apiKey: 'gemini-secret-key', model: 'gemini-2.5-flash' });

    await expect(mediaContentBlock(remote, { protocol: 'gemini' })).rejects.toBeInstanceOf(MediaInputError);
    await expect(adapter.runTurn(turn(videoMessages))).rejects.toMatchObject({ name: 'MediaInputError', status: 400 });
    await expect(adapter.runTurnStream(turn(videoMessages), () => {})).rejects.toMatchObject({ name: 'MediaInputError', status: 400 });
    for (const protocol of ['responses', 'anthropic', 'chat_completions'] as const) {
      expect(() => assertMediaProtocol(videoMessages, protocol)).toThrow(MediaInputError);
      try {
        assertMediaProtocol(videoMessages, protocol);
      } catch (error) {
        expect(error).toMatchObject({ status: 400 });
      }
    }
    expect(() => assertMediaProtocol(videoMessages, 'gemini')).not.toThrow();
    expect(() => assertMediaProtocol(audioMessages, 'gemini')).not.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('pairs tool calls with tool results and keeps tool-media observations as user content [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]', async () => {
    const input = turn([
      message('u1', 'user', [{ type: 'text', text: 'check the clip' }]),
      message('u2', 'user', [{ type: 'text', text: 'and the levels' }]),
      message('a1', 'assistant', [
        { type: 'text', text: 'calling' },
        { type: 'tool_call', toolCallId: 'call-1', name: 'probe', input: { q: 'loud' } },
      ]),
      message('t1', 'tool', [
        { type: 'tool_result', toolCallId: 'call-1', name: 'probe', content: 'quiet', ok: true },
      ]),
      message('obs', 'user', [{ type: 'text', text: 'plain obs' }], 'tool-media-observation'),
      message('obs2', 'user', [
        { type: 'text', text: 'heard this' },
        media('audio', 'audio/wav', { type: 'base64', data: audioData }),
      ], 'tool-media-observation:clip'),
      message('u3', 'user', [
        { type: 'tool_result', toolCallId: 'call-2', name: 'zeta', content: 'done', ok: false },
      ]),
    ]);
    const before = structuredClone(input.messages);
    const { calls } = installFetch(() => jsonResponse(geminiBody([{ text: 'paired' }])));
    const adapter = new GeminiNativeAdapter({ apiKey: 'gemini-secret-key', model: 'gemini-2.5-flash' });

    await adapter.runTurn(input);

    expect(calls[0]!.body).toMatchObject({
      contents: [
        {
          role: 'user',
          parts: [{ text: 'check the clip' }, { text: 'and the levels' }],
        },
        {
          role: 'model',
          parts: [
            { text: 'calling' },
            { functionCall: { name: 'probe', args: { q: 'loud' }, id: 'call-1' } },
          ],
        },
        {
          role: 'user',
          parts: [
            { functionResponse: { name: 'probe', id: 'call-1', response: { result: 'quiet', ok: true } } },
            { text: 'plain obs' },
            { text: 'heard this' },
            { inline_data: { mime_type: 'audio/wav', data: audioData } },
            { functionResponse: { name: 'zeta', id: 'call-2', response: { result: 'done', ok: false } } },
          ],
        },
      ],
    });
    expect(input.messages).toEqual(before);
  });

  it('streams text, reasoning, and tool call deltas with cachedContent and usage [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]', async () => {
    const model = 'gemini-2.5-flash';
    const promptCacheKey = 'cache-key-1';
    const events = [
      { candidates: [{ content: { role: 'model', parts: [{ text: 'Hi' }] } }] },
      { candidates: [{ content: { parts: [{ text: 'hmm', thought: true }] } }] },
      {
        candidates: [{
          content: { parts: [{ functionCall: { name: 'probe', args: { q: 'loud' }, id: 'call-9' } }] },
          finishReason: 'STOP',
        }],
        usageMetadata: {
          promptTokenCount: 11,
          candidatesTokenCount: 3,
          totalTokenCount: 14,
          cachedContentTokenCount: 5,
        },
      },
    ];
    const { calls } = installFetch(() => new Response(sse(events), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }));
    const adapter = new GeminiNativeAdapter({
      apiKey: 'gemini-secret-key',
      model,
      baseUrl: 'https://example.test/v1beta',
    });
    const chunks: unknown[] = [];

    const result = await adapter.runTurnStream(turn(
      [message('u1', 'user', [{ type: 'text', text: 'go' }])],
      { promptCacheKey },
    ), (chunk) => chunks.push(chunk));

    expect(calls[0]!.url).toBe(`https://example.test/v1beta/models/${model}:streamGenerateContent?alt=sse`);
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.headers.get('x-goog-api-key')).toBe('gemini-secret-key');
    expect(calls[0]!.url).not.toContain('gemini-secret-key');
    expect(calls[0]!.body!.cachedContent).toBeUndefined();
    expect(chunks).toEqual([
      { type: 'text_delta', text: 'Hi' },
      { type: 'reasoning_delta', text: 'hmm' },
      { type: 'tool_call_start', toolCallId: 'call-9', name: 'probe' },
      { type: 'tool_call_delta', toolCallId: 'call-9', argumentsFragment: JSON.stringify({ q: 'loud' }) },
      { type: 'done', stopReason: 'tool_use' },
    ]);
    expect(result.stopReason).toBe('tool_use');
    expect(result.usage).toEqual({
      inputTokens: 11,
      outputTokens: 3,
      totalTokens: 14,
      cachedInputTokens: 5,
      requests: 1,
    });
    expect(result.assistantParts).toEqual([
      { type: 'reasoning', text: 'hmm' },
      { type: 'text', text: 'Hi' },
      { type: 'tool_call', toolCallId: 'call-9', name: 'probe', input: { q: 'loud' } },
    ]);
  });

  it('forwards cachedContent only for a Gemini cachedContents resource name [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]', async () => {
    const { calls } = installFetch(() => jsonResponse(geminiBody([{ text: 'ok' }])));
    const adapter = new GeminiNativeAdapter({ apiKey: 'gemini-secret-key', model: 'gemini-2.5-flash' });
    const user = [message('u1', 'user', [{ type: 'text', text: 'go' }])];

    await adapter.runTurn(turn(user, { promptCacheKey: 'ppeng:sess-1:toolset' }));
    expect(calls[0]!.body!.cachedContent).toBeUndefined();
    expect(JSON.stringify(calls[0]!.body)).not.toContain('ppeng:sess-1:toolset');

    await adapter.runTurn(turn(user, { promptCacheKey: 'cachedContents/abc-123' }));
    expect(calls[1]!.body!.cachedContent).toBe('cachedContents/abc-123');

    await adapter.runTurn(turn(user, { promptCacheKey: 'cachedContents/' }));
    expect(calls[2]!.body!.cachedContent).toBeUndefined();

    await adapter.runTurn(turn(user, { promptCacheKey: 'CachedContents/abc' }));
    expect(calls[3]!.body!.cachedContent).toBeUndefined();

    await adapter.runTurn(turn(user, { promptCacheKey: 'cachedContents/abc/extra' }));
    expect(calls[4]!.body!.cachedContent).toBeUndefined();

    await adapter.runTurn(turn(user, { promptCacheKey: 'prefix/cachedContents/abc-123' }));
    expect(calls[5]!.body!.cachedContent).toBeUndefined();

    await adapter.runTurn(turn(user, { promptCacheKey: 'cachedContents/abc.123_x' }));
    expect(calls[6]!.body!.cachedContent).toBe('cachedContents/abc.123_x');
  });

  it('reads non-stream text and reasoning and marks MAX_TOKENS truncated [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]', async () => {
    const model = 'gemini-2.5-flash';
    const { calls } = installFetch(() => jsonResponse(geminiBody(
      [{ text: 'because', thought: true }, { text: 'answer' }],
      'MAX_TOKENS',
      { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14, cachedContentTokenCount: 2 },
    )));
    const adapter = new GeminiNativeAdapter({ apiKey: 'gemini-secret-key', model });

    const result = await adapter.runTurn(turn([message('u1', 'user', [{ type: 'text', text: 'why' }])]));

    expect(calls[0]!.url).toBe(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`);
    expect(calls[0]!.url).not.toContain('gemini-secret-key');
    expect(calls[0]!.headers.get('x-goog-api-key')).toBe('gemini-secret-key');
    expect(result).toMatchObject({
      stopReason: 'end',
      finishReason: 'MAX_TOKENS',
      truncated: true,
      assistantParts: [
        { type: 'reasoning', text: 'because' },
        { type: 'text', text: 'answer' },
      ],
      usage: {
        inputTokens: 10,
        outputTokens: 4,
        totalTokens: 14,
        cachedInputTokens: 2,
        requests: 1,
      },
    });
  });

  it('maps a non-stream functionCall to tool_use [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]', async () => {
    installFetch(() => jsonResponse(geminiBody([
      { functionCall: { name: 'probe', args: { q: 'loud' }, id: 'call-1' } },
    ])));
    const adapter = new GeminiNativeAdapter({ apiKey: 'gemini-secret-key', model: 'gemini-2.5-flash' });

    const result = await adapter.runTurn(turn([message('u1', 'user', [{ type: 'text', text: 'call' }])]));

    expect(result.stopReason).toBe('tool_use');
    expect(result.truncated).toBeUndefined();
    expect(result.assistantParts).toEqual([
      { type: 'tool_call', toolCallId: 'call-1', name: 'probe', input: { q: 'loud' } },
    ]);
  });

  it('round-trips a non-stream thoughtSignature beside functionCall [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]', async () => {
    const { calls } = installFetch(() => jsonResponse(geminiBody([
      { functionCall: { name: 'probe', args: { q: 'loud' }, id: 'call-1' }, thoughtSignature: 'sig-nonstream' },
    ])));
    const adapter = new GeminiNativeAdapter({ apiKey: 'gemini-secret-key', model: 'gemini-2.5-flash' });

    const result = await adapter.runTurn(turn([message('u1', 'user', [{ type: 'text', text: 'call' }])]));

    expect(result.assistantParts).toEqual([
      { type: 'tool_call', toolCallId: 'call-1', name: 'probe', input: { q: 'loud' }, thoughtSignature: 'sig-nonstream' },
    ]);

    await adapter.runTurn(turn([
      message('u2', 'user', [{ type: 'text', text: 'again' }]),
      message('a1', 'assistant', result.assistantParts),
    ]));

    const contents = calls[1]!.body!.contents as Array<{ role: string; parts: unknown[] }>;
    expect(contents.find((entry) => entry.role === 'model')?.parts).toEqual([
      { functionCall: { name: 'probe', args: { q: 'loud' }, id: 'call-1' }, thoughtSignature: 'sig-nonstream' },
    ]);
  });

  it('stores a snake_case thought_signature on the tool_call part [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]', async () => {
    installFetch(() => jsonResponse(geminiBody([
      { functionCall: { name: 'probe', args: { q: 'loud' }, id: 'call-1' }, thought_signature: 'sig-snake' },
    ])));
    const adapter = new GeminiNativeAdapter({ apiKey: 'gemini-secret-key', model: 'gemini-2.5-flash' });

    const result = await adapter.runTurn(turn([message('u1', 'user', [{ type: 'text', text: 'call' }])]));

    expect(result.assistantParts).toEqual([
      { type: 'tool_call', toolCallId: 'call-1', name: 'probe', input: { q: 'loud' }, thoughtSignature: 'sig-snake' },
    ]);
  });

  it('round-trips a streamed thought_signature as a sibling thoughtSignature [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]', async () => {
    const events = [{
      candidates: [{
        content: {
          role: 'model',
          parts: [{
            functionCall: { name: 'probe', args: { q: 'loud' }, id: 'call-9' },
            thought_signature: 'sig-stream',
          }],
        },
        finishReason: 'STOP',
      }],
    }];
    let mode: 'sse' | 'json' = 'sse';
    const { calls } = installFetch(() => (mode === 'sse'
      ? new Response(sse(events), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      : jsonResponse(geminiBody([{ text: 'ok' }]))));
    const adapter = new GeminiNativeAdapter({ apiKey: 'gemini-secret-key', model: 'gemini-2.5-flash' });

    const result = await adapter.runTurnStream(
      turn([message('u1', 'user', [{ type: 'text', text: 'go' }])]),
      () => {},
    );

    expect(result.assistantParts).toEqual([
      { type: 'tool_call', toolCallId: 'call-9', name: 'probe', input: { q: 'loud' }, thoughtSignature: 'sig-stream' },
    ]);

    mode = 'json';
    await adapter.runTurn(turn([
      message('u2', 'user', [{ type: 'text', text: 'again' }]),
      message('a1', 'assistant', result.assistantParts),
    ]));

    const contents = calls[1]!.body!.contents as Array<{ role: string; parts: unknown[] }>;
    expect(contents.find((entry) => entry.role === 'model')?.parts).toEqual([
      { functionCall: { name: 'probe', args: { q: 'loud' }, id: 'call-9' }, thoughtSignature: 'sig-stream' },
    ]);
  });

  it('throws UpstreamHttpError on non-2xx without retrying [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]', async () => {
    const { fetcher } = installFetch(() => new Response('rate limited', { status: 429 }));
    const adapter = new GeminiNativeAdapter({ apiKey: 'gemini-secret-key', model: 'gemini-2.5-flash' });

    const error = await adapter.runTurn(turn([message('u1', 'user', [{ type: 'text', text: 'hi' }])])).then(() => null, (caught: unknown) => caught);

    expect(error).toBeInstanceOf(UpstreamHttpError);
    expect(error).toMatchObject({ status: 429 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each(SUPPORTED_MEDIA)('accepts %s before a mocked 200 [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]', async (mime, kind) => {
    const { calls } = installFetch(() => jsonResponse(geminiBody([{ text: 'ok' }])));
    const adapter = new GeminiNativeAdapter({ apiKey: 'gemini-secret-key', model: 'gemini-2.5-flash' });
    const part = media(kind, mime, { type: 'base64', data: audioData });

    const result = await adapter.runTurn(turn([message('u1', 'user', [part])]));

    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toMatchObject({
      contents: [{ role: 'user', parts: [{ inline_data: { mime_type: mime, data: audioData } }] }],
    });
    expect(result).toMatchObject({ stopReason: 'end', assistantParts: [{ type: 'text', text: 'ok' }] });
  });
});
