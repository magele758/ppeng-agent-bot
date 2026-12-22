import { createId, nowIso } from '../id.js';
import { AuthorizationError } from '../errors.js';
import type { ImChannelService } from './service.js';
import type { ImChannelRecord, ImEventRecord, ImSharedMemoryRecord, ImParticipantRecord } from './types.js';

export interface ParticipantContextMountOptions {
  principalId: string;
  channelId: string;
  participantId: string;
  recentLimit?: number;
  maxChars?: number;
  hotGraphBlock?: string;
}

export interface ParticipantContextMount {
  id: string;
  channelId: string;
  participantId: string;
  messages: ImEventRecord[];
  memories: ImSharedMemoryRecord[];
  text: string;
  truncated: boolean;
  mountedAt: string;
  toString(): string;
}

function safeText(value: unknown): string {
  return String(value ?? '').replace(/[«»]/g, (char) => char === '«' ? '‹' : '›').replace(/\r?\n/g, '\n').trim();
}
function formatMetadata(channel: ImChannelRecord): string {
  const fields = [
    `channel=${channel.id}`,
    `kind=${channel.kind}`,
    `title=${safeText(channel.title)}`,
    `topicStatus=${channel.topicStatus}`
  ];
  if (channel.spaceId) fields.push(`space=${safeText(channel.spaceId)}`);
  if (channel.parentChannelId) fields.push(`parent=${safeText(channel.parentChannelId)}`);
  return `[IM channel ${fields.join(' ')}]`;
}
function formatEvent(event: ImEventRecord): string {
  const body = safeText(event.body);
  if (event.provenance.authority === 'human_direct' && !event.provenance.mustFenceAsData) {
    return `[${event.seq}] ${event.senderId}: ${body}`;
  }
  const authority = safeText(event.provenance.authority);
  const taints = safeText(event.provenance.taintFlags.join(','));
  return `[${event.seq}] «peer-event authority=${authority} taint=${taints}»${body}«end peer-event»`;
}
function bounded(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  if (maxChars <= 0) return { text: '', truncated: true };
  const marker = '\n[context truncated]';
  if (maxChars <= marker.length) return { text: marker.slice(0, maxChars), truncated: true };
  return { text: text.slice(0, maxChars - marker.length) + marker, truncated: true };
}

export function compileParticipantContextMount(
  service: ImChannelService,
  options: ParticipantContextMountOptions
): ParticipantContextMount {
  const principalId = String(options.principalId);
  const channelId = String(options.channelId);
  const participantId = String(options.participantId);
  const channel = service.getChannel(principalId, channelId);
  const participant = service.assertCanActAsParticipant(principalId, channelId, participantId);
  if (!participant.active) throw new AuthorizationError('IM participant is not active');
  const limit = Math.min(500, Math.max(1, Math.floor(options.recentLimit ?? 20)));
  const events = service.listEvents(principalId, channelId, { limit, viewerParticipantId: participantId });
  const memories = service.listVisibleMemories(principalId, participantId, channelId);
  const sections: string[] = [formatMetadata(channel)];
  if (channel.topicStatus === 'resolved' && channel.acceptedEventId) {
    const accepted = events.find((event) => event.id === channel.acceptedEventId)
      ?? service.listEvents(principalId, channelId, { limit: 500 }).find((event) => event.id === channel.acceptedEventId);
    if (accepted) sections.push(`[accepted answer seq=${accepted.seq}] ${formatEvent(accepted)}`);
  }
  if (memories.length) {
    sections.push('[shared memory]');
    for (const memory of memories) sections.push(`- ${safeText(memory.key)}=${safeText(memory.value)} (${memory.verificationState})`);
  }
  if (options.hotGraphBlock?.trim()) sections.push(`[context graph]\n${safeText(options.hotGraphBlock)}`);
  if (events.length) {
    sections.push('[recent events]');
    sections.push(events.map(formatEvent).join('\n'));
  }
  const boundedText = bounded(sections.join('\n'), Math.max(0, Math.floor(options.maxChars ?? 16_000)));
  const mount: ParticipantContextMount = {
    id: createId('im-mount'), channelId, participantId, messages: events, memories,
    text: boundedText.text, truncated: boundedText.truncated, mountedAt: nowIso(),
    toString() { return this.text; }
  };
  return mount;
}

export const compileContextMount = compileParticipantContextMount;
export const mountParticipantContext = compileParticipantContextMount;
export function compileParticipantContextMountText(service: ImChannelService, options: ParticipantContextMountOptions): string {
  return compileParticipantContextMount(service, options).text;
}
export type ContextMount = ParticipantContextMount;
