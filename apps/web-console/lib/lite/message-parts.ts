import type { A2uiMessage } from '../../components/a2ui/types.ts';
import { chatImageRef, isToolObservationCaption, TOOL_OBSERVATION_CAPTION } from '../chat-images.ts';
import { renderMarkdown } from '../markdown.ts';
import type { ChatMessage, MessagePart } from '../types.ts';
import { stripVisibleClockMarks } from '../visible-clock.ts';
import type { LiteMediaClip, LiteMessageView, LiteToolInvocation } from './types.ts';

type ToolResultPart = Extract<MessagePart, { type: 'tool_result' }>;
type ToolCallPart = Extract<MessagePart, { type: 'tool_call' }>;

interface PartBucket {
  texts: string[];
  reasoning: string[];
  images: LiteMessageView['images'];
  audio: LiteMediaClip[];
  video: LiteMediaClip[];
  tools: LiteToolInvocation[];
  a2ui: A2uiMessage[];
}

/** Turn persisted chat rows into the lite transcript. System and tool rows stay hidden. */
export function parseLiteMessages(messages: readonly ChatMessage[]): LiteMessageView[] {
  const results = collectToolResults(messages);
  const views: LiteMessageView[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    pushVisible(views, messages[index], index, results);
  }
  return views;
}

/** Clock marks stay out of the bubble. Markdown is escaped before it becomes HTML. */
export function renderLiteMarkdown(raw: string): string {
  return renderMarkdown(stripVisibleClockMarks(raw));
}

/** Pretty-print a tool payload and clip it so the bubble stays one glance. */
export function formatToolJsonPreview(value: unknown, maxLen = 400): string {
  return clipPreview(previewText(value), maxLen);
}

function pushVisible(
  views: LiteMessageView[],
  message: ChatMessage | undefined,
  index: number,
  results: ReadonlyMap<string, ToolResultPart>,
): void {
  if (!message || hiddenRole(message.role)) return;
  views.push(toLiteView(message, index, results));
}

function hiddenRole(role: string): boolean {
  return role === 'system' || role === 'tool';
}

function toLiteView(
  message: ChatMessage,
  index: number,
  results: ReadonlyMap<string, ToolResultPart>,
): LiteMessageView {
  return viewFromBucket(message, index, readParts(message.parts ?? [], results));
}

function viewFromBucket(message: ChatMessage, index: number, bucket: PartBucket): LiteMessageView {
  return {
    id: viewId(message, index),
    role: message.role,
    createdAt: message.createdAt,
    text: bucket.texts.join('\n'),
    reasoning: bucket.reasoning,
    images: bucket.images,
    audio: bucket.audio,
    video: bucket.video,
    tools: bucket.tools,
    a2uiEnvelopes: bucket.a2ui,
    hasVisibleContent: bucketHasContent(bucket),
    ...sourceIdFields(message),
  };
}

function sourceIdFields(message: ChatMessage): { sourceMessageId?: string } {
  const sourceMessageId = persistedSourceId(message);
  if (!sourceMessageId) return {};
  return { sourceMessageId };
}

function persistedSourceId(message: ChatMessage): string {
  return readMessageId(message);
}

function viewId(message: ChatMessage, index: number): string {
  const id = readMessageId(message);
  return id || `lite-msg-${index}`;
}

function readMessageId(message: ChatMessage): string {
  const raw = (message as { id?: unknown }).id;
  if (typeof raw !== 'string') return '';
  return raw.trim();
}

function bucketHasContent(bucket: PartBucket): boolean {
  return hasCopy(bucket) || hasMedia(bucket);
}

function hasCopy(bucket: PartBucket): boolean {
  return bucket.texts.length > 0 || bucket.reasoning.length > 0;
}

function hasMedia(bucket: PartBucket): boolean {
  return bucket.images.length > 0 || bucket.tools.length > 0 || bucket.a2ui.length > 0 || hasClips(bucket);
}

function hasClips(bucket: PartBucket): boolean {
  return bucket.audio.length > 0 || bucket.video.length > 0;
}

function readParts(parts: readonly MessagePart[], results: ReadonlyMap<string, ToolResultPart>): PartBucket {
  const bucket = emptyBucket();
  for (const part of parts) absorbPart(bucket, part, results);
  return bucket;
}

function emptyBucket(): PartBucket {
  return { texts: [], reasoning: [], images: [], audio: [], video: [], tools: [], a2ui: [] };
}

function absorbPart(bucket: PartBucket, part: MessagePart, results: ReadonlyMap<string, ToolResultPart>): void {
  absorbText(bucket, part);
  absorbReasoning(bucket, part);
  absorbImage(bucket, part);
  absorbAudio(bucket, part);
  absorbVideo(bucket, part);
  absorbTool(bucket, part, results);
  absorbA2ui(bucket, part);
}

function absorbText(bucket: PartBucket, part: MessagePart): void {
  if (part.type !== 'text') return;
  const value = cleanedText(part.text);
  if (!value) return;
  bucket.texts.push(value);
}

function cleanedText(text: string | undefined): string {
  const value = (text ?? '').trim();
  if (!value) return '';
  return isToolObservationCaption(value) ? TOOL_OBSERVATION_CAPTION : value;
}

function absorbReasoning(bucket: PartBucket, part: MessagePart): void {
  if (part.type !== 'reasoning') return;
  const value = (part.text ?? '').trim();
  if (!value) return;
  bucket.reasoning.push(value);
}

function absorbImage(bucket: PartBucket, part: MessagePart): void {
  const ref = chatImageRef(part);
  if (!ref) return;
  bucket.images.push({ assetId: ref.assetId, alt: ref.alt, mimeType: ref.mimeType });
}

function trimmedAsset(assetId: string | undefined): string {
  return (assetId ?? '').trim();
}

function absorbAudio(bucket: PartBucket, part: MessagePart): void {
  if (part.type !== 'audio') return;
  const assetId = trimmedAsset(part.assetId);
  if (!assetId) return;
  bucket.audio.push({
    assetId,
    mimeType: part.mimeType,
    fileName: part.fileName,
    durationMs: part.durationMs,
  });
}

function absorbVideo(bucket: PartBucket, part: MessagePart): void {
  if (part.type !== 'video') return;
  const assetId = trimmedAsset(part.assetId);
  if (!assetId) return;
  bucket.video.push({
    assetId,
    mimeType: part.mimeType,
    fileName: part.fileName,
    durationMs: part.durationMs,
    posterAssetId: part.posterAssetId,
  });
}

function absorbTool(bucket: PartBucket, part: MessagePart, results: ReadonlyMap<string, ToolResultPart>): void {
  if (part.type !== 'tool_call') return;
  bucket.tools.push(pairTool(part, results.get(part.toolCallId)));
}

function pairTool(call: ToolCallPart, result: ToolResultPart | undefined): LiteToolInvocation {
  return {
    toolCallId: call.toolCallId,
    name: call.name,
    input: call.input ?? {},
    resultContent: result?.content,
    ok: result?.ok,
    pending: result === undefined,
  };
}

function absorbA2ui(bucket: PartBucket, part: MessagePart): void {
  if (part.type !== 'surface_update') return;
  for (const envelope of part.messages) pushEnvelope(bucket, envelope);
}

function pushEnvelope(bucket: PartBucket, envelope: unknown): void {
  if (!isA2uiEnvelope(envelope)) return;
  bucket.a2ui.push(envelope);
}

function isA2uiEnvelope(value: unknown): value is A2uiMessage {
  if (!value || typeof value !== 'object') return false;
  return hasSurfaceKey(value);
}

function hasSurfaceKey(value: object): boolean {
  return 'createSurface' in value
    || 'updateComponents' in value
    || 'updateDataModel' in value
    || 'deleteSurface' in value;
}

function collectToolResults(messages: readonly ChatMessage[]): Map<string, ToolResultPart> {
  const map = new Map<string, ToolResultPart>();
  for (const message of messages) rememberResults(map, message);
  return map;
}

function rememberResults(map: Map<string, ToolResultPart>, message: ChatMessage): void {
  if (!carriesToolResult(message.role)) return;
  for (const part of message.parts ?? []) rememberResultPart(map, part);
}

function carriesToolResult(role: string): boolean {
  return role === 'tool' || role === 'assistant';
}

function rememberResultPart(map: Map<string, ToolResultPart>, part: MessagePart): void {
  if (part.type !== 'tool_result' || !part.toolCallId) return;
  map.set(part.toolCallId, part);
}

function previewText(value: unknown): string {
  if (typeof value === 'string') return value;
  return stringifyPreview(value);
}

function stringifyPreview(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? '';
  } catch {
    return String(value);
  }
}

function clipPreview(text: string, maxLen: number): string {
  const flat = text.trim();
  if (flat.length <= maxLen) return flat;
  return cutPreview(flat, maxLen);
}

function cutPreview(flat: string, maxLen: number): string {
  const room = Math.max(0, maxLen - 1);
  return `${flat.slice(0, room)}…`;
}
