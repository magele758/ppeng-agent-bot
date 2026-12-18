import { hasRevokedSharedContext, sharedMessageVisible } from '../bots/shared-context-isolation.js';
import { structureSummary } from '../ingestion/attachment-card.js';
import type { AttachmentRecord } from '../ingestion/attachment-ingest-service.js';
import type { RawAgentRuntime } from '../runtime.js';
import { fenceExternalContent, neutralizeFenceMarkers } from '../safety/external-content.js';
import { redactToolContent } from '../sandbox/result-redaction.js';

const DEFAULT_MAX_CHARS = 1200;
const RECENT_MESSAGES = 24;
const MAX_ENTRY_CHARS = 240;

interface CachedMediaDerivation {
  sessionId?: string;
  sha256: string;
  kind: string;
  payloadJson: string;
  lastAccessedAt: string;
  expiresAt?: string;
}

interface VoiceMediaRuntime extends Pick<RawAgentRuntime, 'getSession' | 'listSessionAttachments'> {
  store: Pick<RawAgentRuntime['store'], 'foldMessages' | 'getDaemonControl' | 'listSentAttachments'> & {
    listMediaDerivationsForSession?(sessionId: string): readonly CachedMediaDerivation[];
  };
}

function textValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function parsePayload(value: string): Record<string, unknown> | undefined {
  try {
    return objectValue(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function transcriptText(value: unknown): string {
  const transcript = objectValue(value);
  const text = textValue(transcript?.text);
  if (text || !Array.isArray(transcript?.segments)) return text;
  return transcript.segments.map((segment) => textValue(objectValue(segment)?.text)).filter(Boolean).join(' ');
}

function frameSummary(frames: unknown): string {
  if (!Array.isArray(frames) || !frames.length) return '';
  const times = frames.slice(0, 4).flatMap((frame) => {
    const seconds = objectValue(frame)?.tSec;
    return typeof seconds === 'number' && Number.isFinite(seconds) ? [`${Number(seconds.toFixed(2))}s`] : [];
  });
  return times.length ? `Keyframes: ${frames.length} (${times.join(', ')})` : `Keyframes: ${frames.length}`;
}

function videoVisualSummary(payload: Record<string, unknown>): string {
  const { width, height, durationMs } = payload;
  const dimensions = typeof width === 'number' && typeof height === 'number' ? `${width}×${height}` : '';
  const duration = typeof durationMs === 'number' ? `${Number((durationMs / 1000).toFixed(2))}s` : '';
  const description = textValue(payload.visualSummary);
  return [inlineText(description, 80), dimensions, duration, frameSummary(payload.keyframes)].filter(Boolean).join(', ');
}

function derivationSummary(row: CachedMediaDerivation): string {
  const payload = parsePayload(row.payloadJson);
  if (!payload) return '';
  if (row.kind === 'audio_stt') return transcriptText(payload);
  const transcript = transcriptText(payload.transcript);
  return [videoVisualSummary(payload), transcript && `Audio transcript: ${inlineText(transcript, 130)}`].filter(Boolean).join(' · ');
}

function attachmentKind({ imageAssetId, kind, mimeType }: AttachmentRecord): string {
  if (imageAssetId) return 'image';
  const family = mimeType?.split('/')[0]?.toLowerCase();
  return family === 'audio' || family === 'video' || family === 'image' ? family : kind;
}

function derivationKey(attachment: AttachmentRecord): string | undefined {
  if (!attachment.sha256) return undefined;
  const kind = attachmentKind(attachment);
  if (kind === 'audio') return `audio_stt:${attachment.sha256}`;
  if (kind === 'video') return `video_bundle:${attachment.sha256}`;
  return undefined;
}

function cachedSummaries(runtime: VoiceMediaRuntime, sessionId: string, attachments: AttachmentRecord[]): Map<string, string> {
  const needed = new Set(attachments.map(derivationKey).filter((key) => key !== undefined));
  const summaries = new Map<string, string>();
  if (!needed.size) return summaries;
  const now = Date.now();
  const rows = (runtime.store.listMediaDerivationsForSession?.(sessionId) ?? [])
    .filter((row) => (!row.sessionId || row.sessionId === sessionId) && (!row.expiresAt || Date.parse(row.expiresAt) > now))
    .sort((left, right) => right.lastAccessedAt.localeCompare(left.lastAccessedAt));
  for (const row of rows) {
    const key = `${row.kind}:${row.sha256}`;
    if (!needed.has(key)) continue;
    const summary = derivationSummary(row);
    if (!summary) continue;
    summaries.set(key, summary);
    needed.delete(key);
    if (!needed.size) break;
  }
  return summaries;
}

function recentMedia(runtime: VoiceMediaRuntime, sessionId: string) {
  const assets = new Set<string>();
  const images = new Map<string, string>();
  for (const message of runtime.store.foldMessages(sessionId).slice(-RECENT_MESSAGES)) {
    const { seq, key, replaces } = message;
    if (message.hidden || !sharedMessageVisible(runtime.store, sessionId, {
      seq, key, replacesStart: replaces?.startSeq, replacesEnd: replaces?.endSeq
    })) continue;
    for (const part of message.parts) {
      if (part.type !== 'image' && part.type !== 'audio' && part.type !== 'video') continue;
      assets.add(part.assetId);
      if (part.type === 'image') images.set(part.assetId, textValue(part.alt) || images.get(part.assetId) || '');
    }
  }
  return { assets, images };
}

function resolvedAttachments(runtime: VoiceMediaRuntime, sessionId: string, assets: ReadonlySet<string>): AttachmentRecord[] {
  const sent = new Set(runtime.store.listSentAttachments(sessionId).map(({ id }) => id));
  return runtime.listSessionAttachments(sessionId).filter((row) => {
    if (row.sessionId !== sessionId || (row.status !== 'ready' && row.status !== 'degraded')) return false;
    return sent.has(row.id) || assets.has(row.id) || assets.has(row.imageAssetId ?? '');
  }).reverse();
}

function clip(value: string, limit: number): string {
  if (value.length <= limit) return value;
  const prefix = value.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
  return `${prefix}…`;
}

function inlineText(text: string, limit: number): string {
  const clean = neutralizeFenceMarkers(redactToolContent(text)).replace(/\s+/g, ' ').trim();
  return clip(clean, limit);
}

function formatSummary(lines: string[], maxChars: number): string {
  if (!lines.length) return '';
  const title = 'Session media for context:\n';
  const frame = { source: 'attachment' as const, label: 'session-media' };
  const budget = maxChars - title.length - fenceExternalContent({ ...frame, body: '' }).length;
  if (budget <= 0) return clip('Session media available', maxChars);
  const entries: string[] = [];
  let used = 0;
  for (const line of lines) {
    const entry = inlineText(line, MAX_ENTRY_CHARS);
    entries.push(entry);
    used += entry.length + 1;
    if (used > budget) break;
  }
  return title + fenceExternalContent({ ...frame, body: clip(entries.join('\n'), budget) });
}

/** Read already-resolved media for a call, without touching the derivation LRU or fetching media. */
export function buildVoiceMediaSummary(runtime: VoiceMediaRuntime, sessionId: string, options?: { maxChars?: number }): string {
  const requested = options?.maxChars ?? DEFAULT_MAX_CHARS;
  const maxChars = Number.isFinite(requested) ? Math.floor(requested) : DEFAULT_MAX_CHARS;
  if (maxChars <= 0) return '';
  const session = runtime.getSession(sessionId);
  if (!session) return '';

  const { assets, images } = recentMedia(runtime, sessionId);
  const attachments = resolvedAttachments(runtime, sessionId, assets);
  const caches = cachedSummaries(runtime, sessionId, attachments);
  const lines: string[] = [];
  const catalog: string[] = [];
  const visual = textValue(session.metadata?.imageVisualSummary);
  if (visual && !hasRevokedSharedContext(runtime.store, sessionId)) lines.push(`Images: ${visual}`);

  for (const attachment of attachments) {
    const kind = attachmentKind(attachment);
    const assetId = attachment.imageAssetId ?? attachment.id;
    const label = `${kind} ${inlineText(attachment.fileName, 64)}`;
    const key = derivationKey(attachment);
    const cached = key && caches.get(key);
    const detail = images.get(assetId) || textValue(attachment.headPreview)
      || structureSummary(attachment.structure) || textValue(attachment.emitText);
    if (kind === 'image') images.delete(assetId);
    if (cached) lines.push(`${label}: ${cached}`);
    else if (detail) catalog.push(`${label}: ${detail}`);
    else catalog.push(label);
  }
  for (const [assetId, caption] of [...images].reverse()) {
    lines.push(caption ? `Image ${assetId}: ${caption}` : `Image ${assetId}`);
  }
  return formatSummary([...lines, ...catalog], maxChars);
}
