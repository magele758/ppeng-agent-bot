import type { TaskMode } from '../runtime/run-profile.js';

export const SUPERVISOR_ACK_KEY_PREFIX = 'supervisor-ack:';

export type WorkClass = 'chat' | 'exact' | 'fast_lookup' | 'heavy';
export type PrefaceKind = 'none' | 'ack';

export interface SupervisorPlan {
  workClass: WorkClass;
  preface: PrefaceKind;
  lane: 'inline' | 'background-goal';
  ackText?: string;
}

export function supervisorAckKey(userMessageId: string): string {
  return `${SUPERVISOR_ACK_KEY_PREFIX}${userMessageId}`;
}

export function isSupervisorAckMessage(message: { key?: string } | null | undefined): boolean {
  return typeof message?.key === 'string' && message.key.startsWith(SUPERVISOR_ACK_KEY_PREFIX);
}

export function supervisorModelView<T extends { key?: string }>(messages: readonly T[]): readonly T[] {
  if (!messages.some((message) => isSupervisorAckMessage(message))) return messages;
  return messages.filter((message) => !isSupervisorAckMessage(message));
}

export function isSlowUserFacingTool(_toolName: string): boolean {
  return false;
}

export function preToolAckForToolCall(_toolName: string, _userText: string): string {
  return '好的，我先查一下，有结果马上同步你。';
}

export function classifySupervisorWork(_userText: string, canonical: boolean): WorkClass {
  return canonical ? 'chat' : 'exact';
}

export function planSupervisorTurn(input: {
  canonical: boolean;
  userText: string;
  workClass?: WorkClass;
  desiredTaskMode?: TaskMode;
}): SupervisorPlan {
  const workClass = input.workClass ?? classifySupervisorWork(input.userText, input.canonical);
  return { workClass, preface: 'none', lane: 'inline' };
}
