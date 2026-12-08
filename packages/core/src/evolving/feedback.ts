import type { SqliteStateStore } from '../storage.js';
import type { AgentCaseRecord } from '../stores/agent-case-store.js';
import type { SessionRecord } from '../types.js';
import {
  applicableContextMismatches,
  focusEvolvingQuery,
  matchesNegativeCondition,
  positiveApplicabilityMatches
} from './case-recall.js';
import { evolvingMasterEnabled } from './feature-flags.js';

export interface EvolvingFeedbackContext {
  queryText?: string;
  turnContext?: string;
  trigger?: string;
  /** When set, only `success` may raise confidence. `partial` and `failure` still clear pending ids. */
  outcome?: string;
}

function pendingCaseIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(String).filter(Boolean);
}

function feedbackDelta(env: NodeJS.ProcessEnv, delta?: number): number {
  if (typeof delta === 'number') return delta;
  return Number(env.RAW_AGENT_EVOLVING_FEEDBACK_DELTA ?? '0.06') || 0.06;
}

function writePositiveFeedback(
  store: SqliteStateStore,
  sessionId: string,
  ids: string[],
  delta: number,
  metadata: SessionRecord['metadata']
): void {
  store.assertCurrentWriter(sessionId);
  for (const id of ids) store.bumpAgentCaseConfidence(id, delta);
  store.updateSession(sessionId, { metadata: { ...metadata, evolvingPendingCaseIds: [] } });
}

function caseApplicabilityText(row: AgentCaseRecord): string {
  const parts = [row.applicableWhen ?? ''];
  if (row.signalsJson) {
    try {
      const parsed = JSON.parse(row.signalsJson) as { trigger?: unknown };
      if (typeof parsed.trigger === 'string') parts.push(parsed.trigger);
    } catch {
      /* malformed signals do not count as a trigger */
    }
  }
  return parts.filter((part) => part.trim()).join('\n');
}

function joinedContext(parts: Array<string | undefined>): string {
  return parts.filter((part) => part?.trim()).join('\n');
}

function cleanTurnText(parts: Array<string | undefined>): string {
  const joined = joinedContext(parts);
  return joined ? focusEvolvingQuery(joined) : '';
}

/**
 * Keep a pending case only when it still exists, is active, and still fits the
 * turn. Missing context preserves the historical bump for every active id.
 * A supplied outcome must be `success` before confidence moves.
 */
export function selectFeedbackCaseIds(
  store: SqliteStateStore,
  ids: string[],
  context?: EvolvingFeedbackContext
): string[] {
  if (context?.outcome && context.outcome !== 'success') return [];
  const cases = store.getAgentCaseStore();
  const negativeQuery = context ? cleanTurnText([context.queryText, context.turnContext]) : '';
  const explicitContext = context ? cleanTurnText([context.turnContext, context.trigger]) : '';
  const relevanceText = context
    ? cleanTurnText([context.queryText, context.turnContext, context.trigger])
    : '';
  // A folded completion passes queryText and no outcome; that path keeps the historical bump.
  // Explicit success, or an explicit turn context, must overlap a declared applicableWhen.
  const judgePositive = Boolean(
    context &&
      (context.outcome === 'success' || context.turnContext?.trim()) &&
      (context.queryText?.trim() || context.turnContext?.trim())
  );
  const eligible: string[] = [];
  for (const id of ids) {
    const row = cases.getById(id);
    if (!row || row.status !== 'active') continue;
    if (negativeQuery && matchesNegativeCondition(row.notApplicableWhen, negativeQuery)) continue;
    if (explicitContext && applicableContextMismatches(caseApplicabilityText(row), explicitContext)) continue;
    if (judgePositive && row.applicableWhen?.trim() && !positiveApplicabilityMatches(row.applicableWhen, relevanceText)) {
      continue;
    }
    eligible.push(id);
  }
  return eligible;
}

/**
 * After a successful turn following an evolving coach advisory, nudge case confidence up.
 * Confidence bumps and the pending-id clear commit together, or not at all.
 * Archived, missing, negatively excluded, and clearly mismatched cases are not bumped.
 */
export function applyEvolvingPositiveFeedback(
  env: NodeJS.ProcessEnv,
  store: SqliteStateStore,
  sessionId: string,
  delta?: number,
  context?: EvolvingFeedbackContext
): void {
  if (!evolvingMasterEnabled(env)) return;
  const session = store.getSession(sessionId);
  if (!session) return;
  const ids = pendingCaseIds(session.metadata.evolvingPendingCaseIds);
  if (ids.length === 0) return;
  store.assertCurrentWriter(sessionId);
  const deltaValue = feedbackDelta(env, delta);
  store.transaction(() => {
    const eligible = selectFeedbackCaseIds(store, ids, context);
    writePositiveFeedback(store, sessionId, eligible, deltaValue, session.metadata);
  });
}
