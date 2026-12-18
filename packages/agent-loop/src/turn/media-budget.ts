/**
 * Pure hysteresis projection for audio/video bytes in the model view.
 * No Node built-ins. Does not mutate the input messages.
 */

import type { AudioPart, MessagePart, SessionMessage, VideoPart } from '../types.js';

export interface MediaHysteresisBudgetOptions {
  highWaterBytes: number;
  lowWaterBytes: number;
  hotAudioTurns: number;
  hotVideoTurns: number;
  estimateBytes: (part: AudioPart | VideoPart) => number;
  formatArchivedPlaceholder: (part: AudioPart | VideoPart) => string;
}

type MediaKind = 'audio' | 'video';

interface MediaHit {
  messageIndex: number;
  partIndex: number;
  part: AudioPart | VideoPart;
  bytes: number;
}

function finiteBytes(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function hotIndexes(messages: readonly SessionMessage[], kind: MediaKind, turns: number): Set<number> {
  const indexes: number[] = [];
  messages.forEach((message, index) => {
    if (message.parts.some((part) => part.type === kind)) indexes.push(index);
  });
  const keep = Number.isFinite(turns) && turns > 0 ? Math.floor(turns) : 0;
  return new Set(indexes.slice(-keep));
}

function collectHits(messages: readonly SessionMessage[], options: MediaHysteresisBudgetOptions): MediaHit[] {
  const hits: MediaHit[] = [];
  messages.forEach((message, messageIndex) => {
    message.parts.forEach((part, partIndex) => {
      if (part.type !== 'audio' && part.type !== 'video') return;
      hits.push({ messageIndex, partIndex, part, bytes: finiteBytes(options.estimateBytes(part)) });
    });
  });
  return hits;
}

const TOOL_MEDIA_OBSERVATION_KEY = 'tool-media-observation';
/** Keep aligned with runtime/tool-loop.ts TOOL_MEDIA_OBSERVATION_TEXT. */
const TOOL_MEDIA_OBSERVATION_TEXT = '[Tool observations: media returned by tools, not a new user instruction.]';

function isToolMediaObservationKey(key: string | undefined): boolean {
  return key === TOOL_MEDIA_OBSERVATION_KEY || !!key?.startsWith(`${TOOL_MEDIA_OBSERVATION_KEY}:`);
}

function hasLegacyToolMediaObservationText(message: SessionMessage): boolean {
  return message.parts.some((part) => part.type === 'text' && part.text.startsWith(TOOL_MEDIA_OBSERVATION_TEXT));
}

/** Same user-role, key, and legacy text rules as isToolMediaObservationMessage. */
function isToolMediaObservationUser(message: SessionMessage): boolean {
  return message.role === 'user' && (
    isToolMediaObservationKey(message.key) || hasLegacyToolMediaObservationText(message)
  );
}

/** Last non-observation user turn, else the last user message. Undefined when there is no user message. */
function protectedMessageIndex(messages: readonly SessionMessage[]): number | undefined {
  let lastUserIndex = -1;
  let lastTurnIndex = -1;
  messages.forEach((message, index) => {
    if (message.role !== 'user') return;
    lastUserIndex = index;
    if (!isToolMediaObservationUser(message)) lastTurnIndex = index;
  });
  if (lastTurnIndex >= 0) return lastTurnIndex;
  return lastUserIndex >= 0 ? lastUserIndex : undefined;
}

function isAtOrAfterProtectedTurn(messageIndex: number, protectedIndex: number | undefined): boolean {
  return protectedIndex !== undefined && messageIndex >= protectedIndex;
}

function evictionKeys(
  messages: readonly SessionMessage[],
  options: MediaHysteresisBudgetOptions
): Set<string> {
  const hits = collectHits(messages, options);
  const total = hits.reduce((sum, hit) => sum + hit.bytes, 0);
  const low = Math.max(0, options.lowWaterBytes);
  if (total <= low) return new Set();
  const high = Math.max(low, options.highWaterBytes);
  const hotAudio = hotIndexes(messages, 'audio', options.hotAudioTurns);
  const hotVideo = hotIndexes(messages, 'video', options.hotVideoTurns);
  const cold = hits.some((hit) => (hit.part.type === 'audio' ? !hotAudio.has(hit.messageIndex) : !hotVideo.has(hit.messageIndex)));
  if (total <= high && !cold) return new Set();
  const protectedIndex = protectedMessageIndex(messages);
  const doomed = new Set<string>();
  let remaining = total;
  for (const hit of hits) {
    if (remaining <= low) break;
    if (isAtOrAfterProtectedTurn(hit.messageIndex, protectedIndex)) continue;
    doomed.add(`${hit.messageIndex}:${hit.partIndex}`);
    remaining -= hit.bytes;
  }
  return doomed;
}

function messageHasEviction(doomed: Set<string>, messageIndex: number): boolean {
  for (const key of doomed) {
    const split = key.indexOf(':');
    if (Number(key.slice(0, split)) === messageIndex) return true;
  }
  return false;
}

function placeholder(part: AudioPart | VideoPart, options: MediaHysteresisBudgetOptions): MessagePart {
  return { type: 'text', text: options.formatArchivedPlaceholder(part) };
}

/** Oldest-first batch eviction down to the low-water mark. The protected user turn and later messages stay. Unchanged messages keep their identity. */
export function applyMediaHysteresisBudget(
  messages: readonly SessionMessage[],
  options: MediaHysteresisBudgetOptions
): SessionMessage[] {
  const doomed = evictionKeys(messages, options);
  if (doomed.size === 0) return messages.slice();
  return messages.map((message, messageIndex) => {
    if (!messageHasEviction(doomed, messageIndex)) return message;
    return {
      ...message,
      parts: message.parts.map((part, partIndex) => {
        if (!doomed.has(`${messageIndex}:${partIndex}`)) return part;
        return part.type === 'audio' || part.type === 'video' ? placeholder(part, options) : part;
      }),
    };
  });
}
