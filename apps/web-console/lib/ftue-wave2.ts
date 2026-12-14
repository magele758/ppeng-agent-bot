/** Pure low-complexity helpers for FTUE Wave 2 workspace, race guards, SSE terminality, and group auto-open. */

export type DefaultBotLoadState = 'idle' | 'loading' | 'ready' | 'error';

export function workspacePatchRevertsOnFailure(requestSeq: number, latestSeq: number): boolean {
  return requestSeq === latestSeq;
}

export function botSurfaceSendGuard(input: {
  playSurface: 'bot' | 'chat';
  selectedSessionId: string | null;
  botId: string;
  botLoadState?: DefaultBotLoadState;
}): 'loading' | 'error' | null {
  if (input.playSurface !== 'bot') return null;
  if (input.selectedSessionId || input.botId) return null;
  return input.botLoadState === 'error' ? 'error' : 'loading';
}

const TERMINAL_SSE_EVENTS = new Set(['result', 'done', 'error']);

export function isTerminalSseEvent(event: string): boolean {
  return TERMINAL_SSE_EVENTS.has(event);
}

export function resolveStreamFinishedStatus(
  endedCleanly: boolean,
  copy: { okText: string; interruptedText: string }
): { text: string; ok: boolean; err: boolean } {
  if (endedCleanly) return { text: copy.okText, ok: true, err: false };
  return { text: copy.interruptedText, ok: false, err: true };
}

export function mergeFirstTaskExample(currentDraft: string, examplePrompt: string): string {
  const trimmed = currentDraft.trim();
  if (!trimmed || trimmed === examplePrompt.trim()) return examplePrompt;
  return `${currentDraft.trimEnd()}\n\n${examplePrompt}`;
}

function nonEmptyId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

export function createdGroupRoomId(response: unknown): string | undefined {
  if (!response || typeof response !== 'object') return undefined;
  const record = response as { id?: unknown; room?: { id?: unknown } };
  return nonEmptyId(record.room?.id) ?? nonEmptyId(record.id);
}

export function formatActionError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
