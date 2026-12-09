import type { SqliteStateStore } from '../storage.js';
import type { AgentCaseRecord } from '../stores/agent-case-store.js';
import type { SessionRecord } from '../types.js';
import {
  matchesNegativeCondition,
  positiveApplicabilityMatches
} from './case-recall.js';
import { evolvingMasterEnabled } from './feature-flags.js';
import { formatEvolvingQueryMessage } from './query-text.js';

export interface EvolvingFeedbackContext {
  queryText?: string;
  userText?: string;
  turnContext?: string;
  trigger?: string;
  /** Contextual feedback requires explicit success. Any outcome clears pending ids. */
  outcome?: 'success' | 'partial' | 'failure' | 'aborted';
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
  const { evolvingPendingTrigger: _trigger, ...rest } = metadata;
  store.updateSession(sessionId, { metadata: { ...rest, evolvingPendingCaseIds: [] } });
}

function caseTrigger(row: AgentCaseRecord): string | undefined {
  if (!row.signalsJson) return undefined;
  try {
    const parsed = JSON.parse(row.signalsJson) as { trigger?: unknown } | null;
    if (typeof parsed?.trigger === 'string') return parsed.trigger;
  } catch {
    /* malformed signals have no trigger */
  }
}

function rawTurnQuery(text: string | undefined): string | undefined {
  return text === undefined ? undefined : formatEvolvingQueryMessage('user', text);
}

function turnQueries(context: EvolvingFeedbackContext): string[] {
  const taskQueries = context.userText === undefined
    ? [context.queryText, rawTurnQuery(context.turnContext)]
    : [rawTurnQuery(context.userText)];
  return [...taskQueries, rawTurnQuery(context.trigger)].filter((text): text is string => Boolean(text?.trim()));
}

/**
 * Keep a pending case only when it still exists, is active, and still fits the
 * turn. The legacy call without outcome or turn context retains its active-id
 * bump. A contextual call requires an explicit success and a matching condition.
 */
export function selectFeedbackCaseIds(
  store: SqliteStateStore,
  ids: string[],
  context?: EvolvingFeedbackContext
): string[] {
  const contextual = context?.outcome !== undefined || context?.turnContext !== undefined;
  if (contextual && context?.outcome !== 'success') return [];
  const cases = store.getAgentCaseStore();
  const queries = context ? turnQueries(context) : [];
  const eligible: string[] = [];
  for (const id of ids) {
    const row = cases.getById(id);
    if (!row || row.status !== 'active') continue;
    if (queries.some((query) => matchesNegativeCondition(row.notApplicableWhen, query))) continue;
    if (contextual) {
      const condition = row.applicableWhen?.trim() || caseTrigger(row);
      if (!queries.some((query) => positiveApplicabilityMatches(condition, query))) continue;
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
  store.transaction(() => {
    const session = store.getSession(sessionId);
    if (!session) return;
    const ids = pendingCaseIds(session.metadata.evolvingPendingCaseIds);
    if (ids.length === 0 && session.metadata.evolvingPendingTrigger === undefined) return;
    store.assertCurrentWriter(sessionId);
    const eligible = selectFeedbackCaseIds(store, ids, context);
    writePositiveFeedback(store, sessionId, eligible, feedbackDelta(env, delta), session.metadata);
  });
}
