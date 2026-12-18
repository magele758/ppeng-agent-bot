import type { MessagePart, SessionMessage } from '../types.js';
import { isToolMediaObservationMessage } from '@ppeng/agent-loop';
import { estimateMessageTokens, estimateTokensFromText } from '../model/token-estimate.js';
import type { AttachmentRecord } from './attachment-ingest-service.js';
import { buildAttachmentCard, type AttachmentCardStore } from './attachment-card.js';

type Lookup = AttachmentCardStore & { getAttachment?(id: string): AttachmentRecord | undefined };

export interface AttachmentContentOptions {
  /** Navigation card token budget (ingestion settings attachmentCardMaxTokens). */
  cardMaxTokens?: number;
}

function safeAttachmentName(name: string): string {
  return name.replace(/[\x00-\x1f\x7f<>`]+/g, ' ').slice(0, 120);
}

function describe(row: AttachmentRecord): MessagePart {
  const source = JSON.stringify({
    file: safeAttachmentName(row.fileName),
    version: row.id,
    image: row.imageAssetId,
    archive: row.artifactHandle
  });
  return {
    type: 'text',
    text: `[User attachment ${source}] Use read_chat_attachment to read this version or list earlier sent originals.`
  };
}

function mediaPartFor(row: AttachmentRecord, parts: MessagePart[]): MessagePart | undefined {
  if (row.kind !== 'audio' && row.kind !== 'video') return undefined;
  if (parts.some((part) => part.type === row.kind && part.assetId === row.id)) return undefined;
  if (row.kind === 'audio') {
    return {
      type: 'audio',
      assetId: row.id,
      mimeType: row.mimeType ?? 'audio/mpeg',
      fileName: row.fileName,
      sizeBytes: row.sizeBytes
    };
  }
  return {
    type: 'video',
    assetId: row.id,
    mimeType: row.mimeType ?? 'video/mp4',
    fileName: row.fileName,
    sizeBytes: row.sizeBytes
  };
}

function refsOf(message: SessionMessage, sessionId: string, lookup: Lookup): AttachmentRecord[] {
  return message.parts
    .flatMap((part) => (part.type === 'text' ? (part.attachmentRefs ?? []) : []))
    .map((ref) => lookup.getAttachment?.(ref.id))
    .filter((row): row is AttachmentRecord => row?.sessionId === sessionId);
}

/** Expand this turn's attachments (images, audio, video, emitText within budget). Returns parts and expanded ids. */
function expandLatest(
  message: SessionMessage,
  rows: AttachmentRecord[],
  remaining: number
): { parts: MessagePart[]; expanded: Set<string>; remaining: number } {
  const linkedImages = new Set(rows.map((row) => row.imageAssetId));
  const parts = message.parts.filter((part) => part.type !== 'image' || !linkedImages.has(part.assetId));
  const expanded = new Set<string>();
  for (const row of rows) {
    parts.push(describe(row));
    if (row.imageAssetId) {
      parts.push({ type: 'image', assetId: row.imageAssetId, mimeType: row.mimeType ?? 'image/png' });
    }
    const media = mediaPartFor(row, parts);
    if (media) parts.push(media);
    if (!row.emitText) continue;
    const cost = estimateTokensFromText(row.emitText);
    if (cost > remaining) continue;
    parts.push({ type: 'text', text: row.emitText });
    expanded.add(row.id);
    remaining -= cost;
  }
  return { parts, expanded, remaining };
}

/**
 * Keep the stored user turn intact. Only this request receives materialized content:
 * per-turn attachment expansion on the newest user message plus a database-backed
 * navigation card for every attachment sent in the session (survives compaction).
 */
export function withAttachmentContent(
  messages: SessionMessage[],
  sessionId: string,
  lookup: Lookup,
  historyTokens: number,
  options: AttachmentContentOptions = {}
): SessionMessage[] {
  let latest = messages.findLast((message) =>
    message.role === 'user' && !isToolMediaObservationMessage(message)
  );
  if (!latest) latest = messages.findLast((message) => message.role === 'user');
  let remaining = Math.max(0, historyTokens - estimateMessageTokens(messages));
  return messages.map((message) => {
    if (message.role !== 'user') return message;
    const rows = refsOf(message, sessionId, lookup);
    if (message !== latest) {
      if (!rows.length) return message;
      const parts = [...message.parts];
      for (const row of rows) {
        parts.push(describe(row));
        const media = mediaPartFor(row, parts);
        if (media) parts.push(media);
      }
      return { ...message, parts };
    }
    const expansion = rows.length
      ? expandLatest(message, rows, remaining)
      : { parts: [...message.parts], expanded: new Set<string>(), remaining };
    remaining = expansion.remaining;
    const card = buildAttachmentCard({
      store: lookup,
      sessionId,
      maxTokens: options.cardMaxTokens,
      expandedIds: expansion.expanded
    });
    if (card) expansion.parts.push({ type: 'text', text: card });
    return { ...message, parts: expansion.parts };
  });
}
