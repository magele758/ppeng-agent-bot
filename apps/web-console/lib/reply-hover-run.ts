import type { FeedSlot } from './feed-window.ts';
import type { ChatMessage } from './types.ts';
import { replySourceText, replyMessageId } from './reply-quote.ts';
import { visibleBriefParts } from './session-brief.ts';
import { quietRoutineResult } from './routine-quiet.ts';
import { parseBotRelayMessage } from './bot-relay-message.ts';

export interface ReplyRun {
  messageIds: string[];
  first: number;
  end: number;
  last: ChatMessage;
  text: string;
}

function replyText(message: ChatMessage & { key?: string }, brief: boolean): string {
  const parts = brief ? visibleBriefParts(message.parts) : message.parts;
  const text = replySourceText(parts);
  if (quietRoutineResult('assistant', message.key, text)) return '';
  if (parseBotRelayMessage('assistant', text)) return '';
  return text;
}

function belongsToReply(slot: FeedSlot, message?: ChatMessage): boolean {
  if (['brief-note', 'approval', 'child-task'].includes(slot.kind)) return !slot.pin;
  if (slot.kind !== 'message') return false;
  return message?.role === 'assistant' || message?.role === 'tool';
}

function assistantPart(slot: FeedSlot, messages: ChatMessage[], brief: boolean) {
  const index = slot.messageIndex;
  if (index == null || slot.kind !== 'message') return;
  const message = messages[index];
  if (message?.role !== 'assistant') return;
  const text = replyText(message, brief);
  if (text.trim()) return { index, text };
}

/** Cap inline reply-run wrapping so long consecutive assistant/tool runs stay virtualized. */
export const MAX_FOLDED_REPLY_RUN_SLOTS = 24;

function buildReplyRun(prose: { index: number; text: string }[], messages: ChatMessage[]): ReplyRun {
  const first = prose[0]!.index;
  const end = prose[prose.length - 1]!.index;
  const last = messages[end]!;
  return {
    first,
    end,
    last,
    messageIds: prose.map(part => replyMessageId(messages[part.index])),
    text: prose.map(part => part.text).join('\n\n')
  };
}

function pushReplyRun(
  out: FeedSlot[],
  run: FeedSlot[],
  prose: { index: number; text: string }[],
  messages: ChatMessage[]
): void {
  if (prose.length < 2) {
    out.push(...run);
    return;
  }
  const replyRun = buildReplyRun(prose, messages);
  if (run.length <= MAX_FOLDED_REPLY_RUN_SLOTS) {
    out.push({ key: run[0]!.key, kind: 'reply-run', folded: run, replyRun });
    return;
  }
  for (const slot of run) out.push({ ...slot, replyRun });
}

/** Keep each segment, but attach one action row to the last prose of a whole answer. */
export function groupReplySlots(slots: FeedSlot[], messages: ChatMessage[], brief: boolean): FeedSlot[] {
  const out: FeedSlot[] = [];
  let run: FeedSlot[] = [];
  let prose: { index: number; text: string }[] = [];
  const flush = () => {
    pushReplyRun(out, run, prose, messages);
    run = [];
    prose = [];
  };
  for (const slot of slots) {
    const index = slot.messageIndex ?? -1;
    const message = messages[index];
    if (!belongsToReply(slot, message)) {
      flush();
      out.push(slot);
      continue;
    }
    run.push(slot);
    const part = assistantPart(slot, messages, brief);
    if (part) prose.push(part);
  }
  flush();
  return out;
}
