import {
  isToolMediaObservationMessage,
  selectCompactableClosedRange as selectCompactableClosedRangeA
} from '@ppeng/agent-loop';
import type { SessionMessage } from '../types.js';

export {
  COMPACT_KEEP_RECENT,
  findPrunableToolResult,
  isContextOverflowError,
  runAutoCompact,
  selectClosedPrefixRange
} from '@ppeng/agent-loop';

export function selectCompactableClosedRange(
  folded: SessionMessage[],
  keepRecent?: number
): { startSeq: number; endSeq: number; older: SessionMessage[] } | null {
  const hasHumanUser = folded.some(message => message.role === 'user' && !isToolMediaObservationMessage(message));
  const normalized = hasHumanUser
    ? folded.map(message => isToolMediaObservationMessage(message)
      ? { ...message, role: 'system' as const }
      : message
    )
    : folded;
  const result = selectCompactableClosedRangeA(normalized, keepRecent);
  return result
    ? { ...result, older: result.older.map(message => folded.find(original => original.id === message.id) ?? message) }
    : null;
}
export type { AutoCompactResult, AutoCompactStore, RunAutoCompactInput } from '@ppeng/agent-loop';
