/**
 * Human-readable parsing/stripping for `[goal:<id>] <body...>` directed messages
 * so raw internal goal UUID prefixes never leak into chat bubbles or sidebar previews.
 */

const GOAL_PREFIX_RE = /^\s*\[goal:([^\]]+)\]\s*([\s\S]*)$/i;

export interface ParsedGoalDirectedMessage {
  goalRef: string;
  body: string;
}

function matchGoalPrefix(text: string): RegExpExecArray | null {
  return GOAL_PREFIX_RE.exec(text);
}

function buildParsedGoalMessage(match: RegExpExecArray): ParsedGoalDirectedMessage | undefined {
  const goalRef = (match[1] ?? '').trim();
  return goalRef ? { goalRef, body: (match[2] ?? '').trim() } : undefined;
}

export function parseGoalDirectedMessage(text: string | null | undefined): ParsedGoalDirectedMessage | undefined {
  if (typeof text !== 'string') return undefined;
  const match = matchGoalPrefix(text);
  return match ? buildParsedGoalMessage(match) : undefined;
}

export function stripGoalDirectedPrefix(text: string): string {
  const parsed = parseGoalDirectedMessage(text);
  if (!parsed) return text;
  return parsed.body || text;
}

export const A2UI_ACTION_SUBMITTED_EVENT = 'ppeng-a2ui-action-submitted';
export const BOT_GOALS_CHANGED_EVENT = 'ppeng-bot-goals-changed';

export function readEventSessionId(event: { detail?: { sessionId?: unknown } } | null | undefined): string | undefined {
  const sessionId = event?.detail?.sessionId;
  return typeof sessionId === 'string' ? sessionId : undefined;
}

/** Refresh only the chat that just submitted the card action. */
export function a2uiActionTargetsSession(detailSessionId: string | undefined, openSessionId: string | null): boolean {
  return Boolean(detailSessionId) && detailSessionId === openSessionId;
}

/** A goals-changed event with no session id refreshes every open goals panel. */
export function botGoalsChangeTargetsSession(detailSessionId: string | undefined, openSessionId: string): boolean {
  return !detailSessionId || detailSessionId === openSessionId;
}
