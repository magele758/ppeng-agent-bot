/**
 * Evolving coach query text: fold view, not WAL listMessages().slice.
 * Compacted / hidden rows must not leak back into the recall query.
 */

import { textSummaryFromParts } from '../model/model-adapters.js';
import type { SessionMessage } from '../types.js';

const DEFAULT_MAX_MESSAGES = 12;
const DEFAULT_MAX_CHARS = 12_000;
const ADVISORY_TEXT = /not applicable when\s*:|shadow coach|\[evolving\]/i;

function excludedFromEvolvingQuery(message: SessionMessage, text: string): boolean {
  if (ADVISORY_TEXT.test(text)) return true;
  if (message.role !== 'system') return false;
  return message.key !== 'compact-summary';
}

export function formatEvolvingQueryMessage(role: SessionMessage['role'], text: string): string {
  // Indented continuations cannot be mistaken for a new role header.
  return `${role}: ${text.replace(/\r?\n/g, '\n  ')}`;
}

export function evolvingQueryTextFromMessages(
  messages: SessionMessage[],
  maxMessages = DEFAULT_MAX_MESSAGES,
  maxChars = DEFAULT_MAX_CHARS
): string {
  const msgs = messages.slice(-maxMessages);
  const lines: string[] = [];
  for (const m of msgs) {
    const sum = textSummaryFromParts(m.parts).trim();
    if (sum && !excludedFromEvolvingQuery(m, sum)) {
      lines.push(formatEvolvingQueryMessage(m.role, sum));
    } else if (m.role === 'user') {
      // A user turn without usable text still ends the previous turn's focus.
      lines.push(formatEvolvingQueryMessage(m.role, ''));
    }
  }
  const query = lines.join('\n');
  if (query.length <= maxChars) return query;
  // The budget can remove history, but must not leave an older user as the focus.
  const latestUser = lines.findLastIndex((line) => line.startsWith('user: '));
  const focusedQuery = latestUser === -1 ? query : lines.slice(latestUser).join('\n');
  return focusedQuery.slice(0, maxChars);
}

export function evolvingQueryText(
  store: { foldMessages(sessionId: string): SessionMessage[] },
  sessionId: string,
  maxMessages = DEFAULT_MAX_MESSAGES
): string {
  return evolvingQueryTextFromMessages(store.foldMessages(sessionId), maxMessages);
}
