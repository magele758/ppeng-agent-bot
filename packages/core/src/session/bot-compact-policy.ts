/**
 * Canonical bot chats compact on two fractions of the model window.
 * Ordinary chats stay on the derived history budget in session-budget.ts.
 * Ratios are constants: no new RAW_AGENT_* switch.
 */

import { toolEvidencePreview } from './tool-evidence-preview.js';
import { contextSourceNavigation } from './context-sources.js';
import { ABSOLUTE_DATE_SUMMARY_RULE } from './conversation-clock.js';
import { CANONICAL_BOT_CHAT_META } from '../bots/types.js';
import type { SessionMessage } from '../types.js';

export const BOT_STRUCTURED_COMPACT_RATIO = 0.5;
export const BOT_HYGIENE_COMPACT_RATIO = 0.85;
/** Structured compact keeps the same recent tail as ordinary auto-compact. */
export const BOT_HYGIENE_KEEP_RECENT = 8;
export const BOT_TOOL_PRUNE_MIN_CHARS = 500;
export const BOT_TOOL_PRUNE_KEEP_CHARS = 400;
/** Hard-overflow compaction tightens the kept tail along this ladder (never below one message). */
export const BOT_OVERFLOW_KEEP_RECENT_LADDER = [8, 4, 2, 1] as const;
/** Forced compaction without an explicit target aims below the send ceiling by this share. */
export const BOT_OVERFLOW_FIT_RATIO = 0.75;
/** When upstream rejects with no reported numeric limit, cut at least half the rejected prompt. */
export const BOT_UNDOC_OVERFLOW_FIT_RATIO = 0.5;
const PRUNED_TOOL_MARKER = 'History source: retained original messages';

/** Starts at `base`, then every tighter rung. */
export function overflowKeepRecentLadder(base: number): number[] {
  const first = Math.max(1, Math.floor(base));
  return [first, ...BOT_OVERFLOW_KEEP_RECENT_LADDER.filter((rung) => rung < first)];
}

export function isPrunedToolContent(content: string): boolean {
  return content.includes(PRUNED_TOOL_MARKER);
}

export const BOT_STRUCTURED_SECTIONS = [
  'Goal',
  'Constraints',
  'Progress',
  'Decisions',
  'Files',
  'Next steps'
] as const;

export type BotCompactTier = 'structured' | 'hygiene';

export function isCanonicalBotChat(session: {
  metadata?: Record<string, unknown> | null;
}): boolean {
  return session.metadata?.[CANONICAL_BOT_CHAT_META] === true;
}

export function botCompactTokenThresholds(maxContextTokens: number): {
  structuredTokens: number;
  hygieneTokens: number;
} {
  const windowTokens = Math.max(1, Math.floor(maxContextTokens));
  return {
    structuredTokens: Math.floor(windowTokens * BOT_STRUCTURED_COMPACT_RATIO),
    hygieneTokens: Math.floor(windowTokens * BOT_HYGIENE_COMPACT_RATIO)
  };
}

/** Highest tier that applies. Overflow force still compacts, using structured when under 85%. */
export function selectBotCompactTier(
  estimatedTokens: number,
  thresholds: { structuredTokens: number; hygieneTokens: number; historyTokens?: number },
  force = false
): BotCompactTier | null {
  if (estimatedTokens >= thresholds.hygieneTokens) return 'hygiene';
  const overSendCeiling =
    typeof thresholds.historyTokens === 'number' && estimatedTokens > thresholds.historyTokens;
  if (estimatedTokens >= thresholds.structuredTokens || overSendCeiling || force) return 'structured';
  return null;
}

/**
 * `context_budget` means a compact was required and did not land.
 * A turn that fits the send ceiling must not record that skip.
 */
export function shouldRecordContextBudgetSkip(
  estimatedTokens: number,
  thresholds: { structuredTokens: number; historyTokens: number },
  compacted: boolean
): boolean {
  if (compacted) return false;
  return estimatedTokens >= thresholds.structuredTokens || estimatedTokens > thresholds.historyTokens;
}

export function botCompactInstruction(tier: BotCompactTier, priorSummary?: string): string {
  const prior = priorSummary?.trim() ?? '';
  let head: string;
  switch (tier) {
    case 'structured':
      head = [
        'Structured compaction for a continuing bot chat.',
        'Write a continuation summary with exactly these sections:',
        ...BOT_STRUCTURED_SECTIONS.map((section) => `- ${section}`)
      ].join('\n');
      break;
    case 'hygiene':
      head = [
        'Session hygiene compaction for a continuing bot chat.',
        'This is the safety-net pass. Drop stale tool chatter and keep only the active task.'
      ].join('\n');
      break;
    default: {
      const unreachable: never = tier;
      return unreachable;
    }
  }
  const dated = [head, ABSOLUTE_DATE_SUMMARY_RULE,
    'Completed goals are historical evidence. Keep relevant outcomes and lessons only. The goal scheduler owns pending work. Omit its task list, execution commands and historical next steps, including those in a previous summary.',
    'When images were discussed, preserve referenced image and attachment IDs and the key visual findings.',
  ].join('\n');
  if (!prior) return dated;
  return [
    dated,
    'A summary already exists. Update it incrementally. Do not rewrite the full history from scratch.',
    'Existing summary:',
    prior
  ].join('\n');
}

/** Shorten large tool outputs in the span about to be summarized. Does not touch the kept tail. */
export function pruneLargeToolOutputs(messages: readonly SessionMessage[]): SessionMessage[] {
  return messages.map((message) => {
    let changed = false;
    const parts = message.parts.map((part) => {
      if (part.type !== 'tool_result' || part.content.length < BOT_TOOL_PRUNE_MIN_CHARS || isPrunedToolContent(part.content)) return part;
      const nav = contextSourceNavigation([message]);
      const maxPreview = Math.max(32, Math.min(BOT_TOOL_PRUNE_KEEP_CHARS, part.content.length - nav.length - 4));
      const candidate = `${toolEvidencePreview(part.content, maxPreview)}\n${nav}`;
      if (candidate.length >= part.content.length) return part;
      changed = true;
      return {
        ...part,
        content: candidate
      };
    });
    return changed ? { ...message, parts } : message;
  });
}

export function isGoalCommand(message:SessionMessage):boolean {
  return message.role === 'system' && message.key?.startsWith('goal-execution:') === true;
}

export function botSummaryHistory(messages:SessionMessage[],hasPrior:boolean):SessionMessage[] {
  return messages.filter(message => !isGoalCommand(message) && !(hasPrior && message.key === 'compact-summary'));
}
