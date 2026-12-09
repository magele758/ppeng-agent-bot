/**
 * Human-readable parsing/stripping for `[goal:<id>] <body...>` directed messages
 * so raw internal goal UUID prefixes never leak into chat bubbles or sidebar previews.
 */

const GOAL_PREFIX_RE = /^\s*\[goal:([^\]]+)\]\s*([\s\S]*)$/i;

export interface ParsedGoalDirectedMessage {
  goalRef: string;
  body: string;
}

export function parseGoalDirectedMessage(text: string | null | undefined): ParsedGoalDirectedMessage | undefined {
  if (typeof text !== 'string') return undefined;
  const match = GOAL_PREFIX_RE.exec(text);
  if (!match) return undefined;
  const goalRef = (match[1] ?? '').trim();
  const body = (match[2] ?? '').trim();
  if (!goalRef) return undefined;
  return { goalRef, body };
}

export function stripGoalDirectedPrefix(text: string): string {
  const parsed = parseGoalDirectedMessage(text);
  if (!parsed) return text;
  return parsed.body || text;
}

export const A2UI_ACTION_SUBMITTED_EVENT = 'ppeng-a2ui-action-submitted';
export const BOT_GOALS_CHANGED_EVENT = 'ppeng-bot-goals-changed';
