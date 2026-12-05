import type { SqliteStateStore } from '../storage.js';
import type { SessionRecord } from '../types.js';
import { evolvingMasterEnabled } from './feature-flags.js';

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

/**
 * After a successful turn following an evolving coach advisory, nudge case confidence up.
 * Confidence bumps and the pending-id clear commit together, or not at all.
 */
export function applyEvolvingPositiveFeedback(
  env: NodeJS.ProcessEnv,
  store: SqliteStateStore,
  sessionId: string,
  delta?: number
): void {
  if (!evolvingMasterEnabled(env)) return;
  const session = store.getSession(sessionId);
  if (!session) return;
  const ids = pendingCaseIds(session.metadata.evolvingPendingCaseIds);
  if (ids.length === 0) return;
  store.assertCurrentWriter(sessionId);
  store.transaction(() => writePositiveFeedback(store, sessionId, ids, feedbackDelta(env, delta), session.metadata));
}
