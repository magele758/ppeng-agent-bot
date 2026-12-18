/**
 * Gemini native generateContent adapter.
 * Static imports stay free of node:* so the mini graph is not pulled in.
 */

import { parseModelToolArguments } from './parse-tool-arguments.js';
import { assertMediaProtocol, buildMediaUserContent, mediaContentBlock } from './media-content.js';
import { normalizeRemoteSecret } from './remote-env.js';
import { resolveModelStopReason } from './stop-reason.js';
import { formatToolResultForLlm } from './tool-result-problem.js';
import { isTruncatedFinish } from './usage.js';
import { midStreamError, prematureStreamEnd, upstreamHttpError } from './upstream-error.js';
import { pickUpstreamRequestIdFromHeaders, resolveUpstreamRequestId, wrapResponseToCaptureUpstreamRequestId } from './upstream-request-id.js';
import type { MessagePart, ModelAdapter, ModelStreamChunk, ModelTurnInput, ModelTurnResult, SessionMessage, SummaryInput, TextCompletionInput, TokenUsage, ToolContract, ToolResultPart } from '../types.js';

export interface GeminiNativeAdapterOptions {
  apiKey: string;
  model: string;
  /** Defaults to https://generativelanguage.googleapis.com/v1beta */
  baseUrl?: string;
}

const DEFAULT_GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const TOOL_MEDIA_OBSERVATION_KEY = 'tool-media-observation';
const TOOL_MEDIA_OBSERVATION_TEXT = '[Tool observations: media returned by tools, not a new user instruction.]';

type JsonRecord = Record<string, unknown>;
type GeminiRole = 'user' | 'model';

interface GeminiToolSlot {
  id: string;
  name: string;
  args: string;
  order: number;
  thoughtSignature?: string;
}

type GeminiToolCallPart = Extract<MessagePart, { type: 'tool_call' }> & { thoughtSignature?: string };

interface GeminiAgg {
  text: string;
  reasoning: string;
  tools: Map<string, GeminiToolSlot>;
  finishReason?: string;
  usage?: TokenUsage;
  sawCandidate: boolean;
  completed: boolean;
}

function isRecord(value: unknown): value is JsonRecord {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function stripQueryKey(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  try {
    const url = new URL(trimmed);
    url.searchParams.delete('key');
    url.searchParams.delete('api_key');
    url.username = '';
    url.password = '';
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}${url.search}`;
  } catch {
    return trimmed.replace(/([?&])(key|api_key)=[^&]*/gi, '').replace(/[?&]$/, '').replace(/\?&/, '?');
  }
}

function modelPath(model: string): string {
  const name = model.replace(/^\/+/, '').replace(/^models\//, '');
  return `models/${encodeURIComponent(name)}`;
}

function endpoint(baseUrl: string, model: string, stream: boolean): string {
  const root = baseUrl.replace(/\/+$/, '');
  const action = stream ? 'streamGenerateContent' : 'generateContent';
  const url = `${root}/${modelPath(model)}:${action}`;
  return stream ? `${url}?alt=sse` : url;
}

function textOf(parts: MessagePart[]): string {
  return parts.filter((part) => part.type === 'text').map((part) => part.text).join('\n').trim();
}

function isRequestContext(message: SessionMessage): boolean {
  return message.role === 'system' && message.key === 'request-context-notice';
}

function isToolMediaObservation(message: SessionMessage): boolean {
  return message.role === 'user' && (
    message.key === TOOL_MEDIA_OBSERVATION_KEY
    || !!message.key?.startsWith(`${TOOL_MEDIA_OBSERVATION_KEY}:`)
    || message.parts.some((part) => part.type === 'text' && part.text.startsWith(TOOL_MEDIA_OBSERVATION_TEXT))
  );
}

function mediaOptions(input: ModelTurnInput) {
  return {
    protocol: 'gemini' as const,
    resolveImage: input.resolveImageDataUrl,
    resolveMedia: input.resolveMediaDataUrl,
    signal: input.signal,
  };
}

function isToolResult(part: MessagePart): part is ToolResultPart {
  return part.type === 'tool_result';
}

function functionResponsePart(part: ToolResultPart): JsonRecord {
  return {
    functionResponse: {
      name: part.name,
      id: part.toolCallId,
      response: { result: formatToolResultForLlm(part), ok: part.ok },
    },
  };
}

async function userParts(message: SessionMessage, input: ModelTurnInput): Promise<JsonRecord[]> {
  const options = mediaOptions(input);
  if (isToolMediaObservation(message)) return buildMediaUserContent(message.parts, options);
  const parts: JsonRecord[] = [];
  let text = '';
  const flush = () => {
    if (!text.trim()) return;
    parts.push({ text: text.trim() });
    text = '';
  };
  for (const part of message.parts) {
    if (part.type === 'text') {
      text += (text ? '\n' : '') + part.text;
      continue;
    }
    if (part.type === 'tool_result') {
      flush();
      parts.push(functionResponsePart(part));
      continue;
    }
    if (part.type === 'image' || part.type === 'audio' || part.type === 'video') {
      flush();
      parts.push(await mediaContentBlock(part, options));
    }
  }
  flush();
  return parts;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function geminiFunctionCallPart(part: GeminiToolCallPart): JsonRecord {
  const functionCall = { name: part.name, args: part.input ?? {}, id: part.toolCallId };
  const thoughtSignature = nonEmptyString(part.thoughtSignature);
  if (!thoughtSignature) return { functionCall };
  return { functionCall, thoughtSignature };
}

function modelParts(message: SessionMessage): JsonRecord[] {
  const parts: JsonRecord[] = [];
  for (const part of message.parts) {
    if (part.type === 'text' && part.text.trim()) parts.push({ text: part.text });
    else if (part.type === 'tool_call') parts.push(geminiFunctionCallPart(part));
  }
  return parts;
}

function pushContent(contents: Array<{ role: GeminiRole; parts: JsonRecord[] }>, role: GeminiRole, parts: JsonRecord[]): void {
  if (parts.length === 0) return;
  const last = contents[contents.length - 1];
  if (last && last.role === role) last.parts.push(...parts);
  else contents.push({ role, parts: [...parts] });
}

function systemInstructionText(input: ModelTurnInput): string {
  const extras = input.messages
    .filter((message) => message.role === 'system' && !isRequestContext(message))
    .map((message) => textOf(message.parts))
    .filter((text) => text.length > 0);
  return [input.systemPrompt, ...extras].filter((text) => text.trim().length > 0).join('\n\n');
}

async function buildContents(input: ModelTurnInput): Promise<Array<{ role: GeminiRole; parts: JsonRecord[] }>> {
  const contents: Array<{ role: GeminiRole; parts: JsonRecord[] }> = [];
  for (const message of input.messages) {
    if (message.role === 'system' && !isRequestContext(message)) continue;
    if (message.role === 'tool') {
      const parts = message.parts.filter(isToolResult).map((part) => functionResponsePart(part));
      pushContent(contents, 'user', parts);
      continue;
    }
    if (message.role === 'assistant') {
      pushContent(contents, 'model', modelParts(message));
      continue;
    }
    pushContent(contents, 'user', await userParts(message, input));
  }
  return contents;
}

function functionDeclarations(tools: ToolContract[]): JsonRecord[] {
  return [...tools].sort((a, b) => a.name.localeCompare(b.name)).map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema && Object.keys(tool.inputSchema).length > 0 ? tool.inputSchema : { type: 'object', properties: {} },
  }));
}

const GEMINI_CACHED_CONTENT_NAME = /^cachedContents\/[A-Za-z0-9._-]+$/;

function geminiCachedContentName(key: string | undefined): string | undefined {
  if (!key || !GEMINI_CACHED_CONTENT_NAME.test(key)) return undefined;
  return key;
}

function applyCachedContent(body: JsonRecord, key: string | undefined): void {
  const name = geminiCachedContentName(key);
  if (name) body.cachedContent = name;
}

async function buildRequestBody(input: ModelTurnInput, jsonMode = false): Promise<JsonRecord> {
  assertMediaProtocol(input.messages, 'gemini');
  const system = systemInstructionText(input);
  const body: JsonRecord = { contents: await buildContents(input) };
  if (system) body.system_instruction = { parts: [{ text: system }] };
  if (input.tools.length > 0) body.tools = [{ functionDeclarations: functionDeclarations(input.tools) }];
  applyCachedContent(body, input.promptCacheKey);
  if (jsonMode) body.generationConfig = { responseMimeType: 'application/json' };
  return body;
}

function observeRequestBody(input: ModelTurnInput, body: JsonRecord): void {
  try { input.observeRequestBody?.(body); } catch { /* Observation must not interrupt a request. */ }
}

function toNonNegInt(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

function normalizeGeminiUsage(raw: unknown): TokenUsage | undefined {
  const usage = isRecord(raw) ? raw : undefined;
  if (!usage) return undefined;
  if (!('promptTokenCount' in usage) && !('candidatesTokenCount' in usage) && !('totalTokenCount' in usage)) return undefined;
  const inputTokens = toNonNegInt(usage.promptTokenCount);
  const outputTokens = toNonNegInt(usage.candidatesTokenCount);
  const reported = toNonNegInt(usage.totalTokenCount);
  const normalized: TokenUsage = {
    inputTokens,
    outputTokens,
    totalTokens: reported > 0 ? reported : inputTokens + outputTokens,
    requests: 1,
  };
  const cached = toNonNegInt(usage.cachedContentTokenCount);
  if (cached > 0) normalized.cachedInputTokens = cached;
  return normalized;
}

function emptyAgg(): GeminiAgg {
  return { text: '', reasoning: '', tools: new Map(), sawCandidate: false, completed: false };
}

function geminiThoughtSignature(part: JsonRecord): string | undefined {
  return nonEmptyString(part.thoughtSignature) ?? nonEmptyString(part.thought_signature);
}

function keepThoughtSignature(slot: GeminiToolSlot, signature: string | undefined): void {
  const next = nonEmptyString(signature);
  if (next) slot.thoughtSignature = next;
}

function rememberTool(
  agg: GeminiAgg,
  call: JsonRecord,
  onChunk?: (chunk: ModelStreamChunk) => void,
  thoughtSignature?: string,
): void {
  const name = typeof call.name === 'string' ? call.name : '';
  if (!name) return;
  const id = typeof call.id === 'string' && call.id ? call.id : `call_${agg.tools.size}`;
  const argsText = typeof call.args === 'string' ? call.args : JSON.stringify(call.args ?? {});
  let slot = agg.tools.get(id);
  if (!slot) {
    slot = { id, name, args: '', order: agg.tools.size };
    agg.tools.set(id, slot);
    onChunk?.({ type: 'tool_call_start', toolCallId: id, name });
  }
  if (name) slot.name = name;
  keepThoughtSignature(slot, thoughtSignature);
  if (argsText && argsText !== slot.args) {
    slot.args = argsText;
    onChunk?.({ type: 'tool_call_delta', toolCallId: id, argumentsFragment: argsText });
  }
}

function consumePart(part: JsonRecord, agg: GeminiAgg, onChunk?: (chunk: ModelStreamChunk) => void): void {
  if (isRecord(part.functionCall)) {
    rememberTool(agg, part.functionCall, onChunk, geminiThoughtSignature(part));
    return;
  }
  const thought = part.thought === true || typeof part.thought === 'string';
  const thoughtText = typeof part.thought === 'string' ? part.thought : typeof part.text === 'string' ? part.text : '';
  if (thought && thoughtText) {
    agg.reasoning += thoughtText;
    onChunk?.({ type: 'reasoning_delta', text: thoughtText });
    return;
  }
  if (typeof part.text === 'string' && part.text) {
    agg.text += part.text;
    onChunk?.({ type: 'text_delta', text: part.text });
  }
}

function applyGeminiBody(body: JsonRecord, agg: GeminiAgg, onChunk?: (chunk: ModelStreamChunk) => void): void {
  if (body.error) throw midStreamError('Gemini', body.error);
  const usage = normalizeGeminiUsage(body.usageMetadata);
  if (usage) agg.usage = usage;
  const candidates = Array.isArray(body.candidates) ? body.candidates : [];
  const candidate = isRecord(candidates[0]) ? candidates[0] : undefined;
  if (!candidate) {
    const feedback = isRecord(body.promptFeedback) ? body.promptFeedback : undefined;
    if (feedback?.blockReason && !agg.sawCandidate) throw midStreamError('Gemini', feedback);
    return;
  }
  agg.sawCandidate = true;
  if (typeof candidate.finishReason === 'string' && candidate.finishReason) {
    agg.finishReason = candidate.finishReason;
    agg.completed = true;
  }
  const content = isRecord(candidate.content) ? candidate.content : undefined;
  const parts = Array.isArray(content?.parts) ? content.parts : [];
  for (const part of parts) if (isRecord(part)) consumePart(part, agg, onChunk);
}

function toolCallFromSlot(tool: GeminiToolSlot): GeminiToolCallPart {
  const part: GeminiToolCallPart = {
    type: 'tool_call',
    toolCallId: tool.id,
    name: tool.name,
    input: parseModelToolArguments(tool.args),
  };
  const thoughtSignature = nonEmptyString(tool.thoughtSignature);
  if (thoughtSignature) part.thoughtSignature = thoughtSignature;
  return part;
}

function resultFromAgg(agg: GeminiAgg): ModelTurnResult {
  const assistantParts: MessagePart[] = [];
  if (agg.reasoning.trim()) assistantParts.push({ type: 'reasoning', text: agg.reasoning });
  if (agg.text) assistantParts.push({ type: 'text', text: agg.text });
  const tools = [...agg.tools.values()].sort((a, b) => a.order - b.order);
  for (const tool of tools) assistantParts.push(toolCallFromSlot(tool));
  const toolCount = tools.length;
  const result: ModelTurnResult = {
    assistantParts,
    stopReason: resolveModelStopReason(agg.finishReason, toolCount),
    finishReason: agg.finishReason,
  };
  if (agg.usage) result.usage = agg.usage;
  if (isTruncatedFinish(agg.finishReason)) result.truncated = true;
  return result;
}

async function readSse(body: ReadableStream<Uint8Array>, onData: (data: string) => void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const flush = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const data = trimmed.slice(5).trim();
    if (data) onData(data);
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) flush(line);
    }
    buffer += decoder.decode();
    if (buffer.trim()) flush(buffer);
  } catch (error) {
    reader.cancel().catch(() => undefined);
    throw error;
  }
}

function parseJson(data: string): JsonRecord | undefined {
  try {
    const value: unknown = JSON.parse(data);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function geminiHeaders(apiKey: string): Record<string, string> {
  return { 'content-type': 'application/json', 'x-goog-api-key': apiKey };
}

async function postGemini(url: string, body: JsonRecord, apiKey: string, signal?: AbortSignal): Promise<{ data: JsonRecord; requestId?: string }> {
  const response = await fetch(url, { method: 'POST', headers: geminiHeaders(apiKey), body: JSON.stringify(body), signal });
  const text = await response.text();
  const requestId = resolveUpstreamRequestId({ headers: response.headers, bodyText: text });
  if (!response.ok) throw upstreamHttpError('Gemini request failed', response, text, requestId);
  return { data: JSON.parse(text) as JsonRecord, requestId };
}

async function openGeminiStream(url: string, body: JsonRecord, apiKey: string, signal?: AbortSignal): Promise<{ body: ReadableStream<Uint8Array>; requestId: () => string | undefined }> {
  const raw = await fetch(url, { method: 'POST', headers: geminiHeaders(apiKey), body: JSON.stringify(body), signal });
  if (!raw.ok || !raw.body) {
    const text = await raw.text();
    throw upstreamHttpError('Gemini stream failed', raw, text, resolveUpstreamRequestId({ headers: raw.headers, bodyText: text }));
  }
  let requestId = pickUpstreamRequestIdFromHeaders(raw.headers);
  const response = wrapResponseToCaptureUpstreamRequestId(raw, (id) => { if (!requestId) requestId = id; });
  return { body: response.body!, requestId: () => requestId };
}

function plainMediaSummary(part: MessagePart): string {
  if (part.type === 'image' || part.type === 'audio' || part.type === 'video') return `[${part.type} ${part.assetId}]`;
  return '';
}

function plainPartSummary(part: MessagePart): string {
  if (part.type === 'text' || part.type === 'reasoning') return part.text;
  if (part.type === 'tool_call') return `[tool ${part.name}]`;
  if (part.type === 'tool_result') return `[result ${part.name}] ${part.content}`;
  return plainMediaSummary(part);
}

function plainSummary(messages: SessionMessage[]): string {
  return messages
    .map((message) => message.parts.map(plainPartSummary).filter((line) => line.length > 0).join('\n'))
    .join('\n');
}

export class GeminiNativeAdapter implements ModelAdapter {
  readonly name = 'gemini-native';
  readonly modelName: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(options: GeminiNativeAdapterOptions) {
    this.apiKey = normalizeRemoteSecret(options.apiKey);
    this.modelName = normalizeRemoteSecret(options.model);
    const configured = normalizeRemoteSecret(options.baseUrl);
    this.baseUrl = stripQueryKey(configured || DEFAULT_GEMINI_BASE);
  }

  async completeText(input: TextCompletionInput): Promise<string> {
    const body: JsonRecord = { contents: [{ role: 'user', parts: [{ text: input.user }] }] };
    if (input.system.trim()) body.system_instruction = { parts: [{ text: input.system }] };
    if (input.jsonMode) body.generationConfig = { responseMimeType: 'application/json' };
    const url = endpoint(this.baseUrl, this.modelName, false);
    const { data } = await postGemini(url, body, this.apiKey, input.signal);
    const agg = emptyAgg();
    applyGeminiBody(data, agg);
    return agg.text.trim();
  }

  async summarizeMessages(input: SummaryInput): Promise<string> {
    return this.completeText({
      system: 'Summarize the conversation state for continuation. Preserve tasks, decisions, risks, and pending work. Write every date as an absolute YYYY-MM-DD.',
      user: plainSummary(input.messages),
    });
  }

  async runTurn(input: ModelTurnInput): Promise<ModelTurnResult> {
    const body = await buildRequestBody(input);
    observeRequestBody(input, body);
    const url = endpoint(this.baseUrl, this.modelName, false);
    const { data, requestId } = await postGemini(url, body, this.apiKey, input.signal);
    const agg = emptyAgg();
    applyGeminiBody(data, agg);
    const result = resultFromAgg(agg);
    if (requestId) result.requestId = requestId;
    return result;
  }

  async runTurnStream(input: ModelTurnInput, onChunk: (chunk: ModelStreamChunk) => void): Promise<ModelTurnResult> {
    const body = await buildRequestBody(input);
    observeRequestBody(input, body);
    const url = endpoint(this.baseUrl, this.modelName, true);
    const stream = await openGeminiStream(url, body, this.apiKey, input.signal);
    const agg = emptyAgg();
    await readSse(stream.body, (data) => {
      if (data === '[DONE]') {
        agg.completed = true;
        return;
      }
      const parsed = parseJson(data);
      if (parsed) applyGeminiBody(parsed, agg, onChunk);
    });
    if (!agg.completed) throw prematureStreamEnd('Gemini', 'finishReason');
    const result = resultFromAgg(agg);
    onChunk({ type: 'done', stopReason: result.stopReason });
    const requestId = stream.requestId();
    if (requestId) result.requestId = requestId;
    return result;
  }
}
