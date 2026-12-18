import { stripVisibleClockMarks } from './visible-clock.ts';
import type { ChatMessage } from './types.ts';
import { readStoredReplyTo } from './reply-quote.ts';

export function userMessageText(message: ChatMessage): string {
  return stripVisibleClockMarks(message.parts.filter(part => part.type === 'text').map(part => part.text).join('\n'));
}

function cleanId(id: string | undefined): string {
  return (id ?? '').trim();
}

function assetIdOf(part: ChatMessage['parts'][number], type: 'audio' | 'video'): string {
  if (part.type !== type) return '';
  return cleanId(part.assetId);
}

function textRefIds(part: ChatMessage['parts'][number]): string[] {
  if (part.type !== 'text') return [];
  return (part.attachmentRefs ?? []).map(ref => cleanId(ref.id));
}

function appendId(seen: Set<string>, out: string[], id: string): void {
  if (!id || seen.has(id)) return;
  seen.add(id);
  out.push(id);
}

function uniqueIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) appendId(seen, out, id);
  return out;
}

function mergeAttachmentIds(parts: ChatMessage['parts']): string[] {
  return uniqueIds([
    ...parts.flatMap(textRefIds),
    ...parts.map(part => assetIdOf(part, 'audio')),
    ...parts.map(part => assetIdOf(part, 'video')),
  ]);
}

export function retryMessageBody(message: ChatMessage) {
  return {
    message: userMessageText(message),
    imageAssetIds: message.parts.filter(part => part.type === 'image').map(part => part.assetId),
    attachmentIds: mergeAttachmentIds(message.parts),
    replyTo: readStoredReplyTo(message) ?? undefined
  };
}

export function messageRetryBusy(sending: boolean, status?: string, sharedStatus?: string): boolean {
  return sending || [status, sharedStatus].some(value => value === 'running' || value === 'waiting_approval');
}

type RetryPorts = {
  lock: { current: boolean };
  selected: () => string | null;
  busy: () => boolean;
  run: (sessionId: string, message: ChatMessage) => Promise<void>;
};

export async function runMessageRetry(ports: RetryPorts, sessionId: string, message: ChatMessage): Promise<void> {
  if (ports.lock.current || ports.busy()) return;
  if (ports.selected() !== sessionId) return;
  ports.lock.current = true;
  try { await ports.run(sessionId, message); }
  finally { ports.lock.current = false; }
}
