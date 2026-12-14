export interface PlayStatusMessage {
  text: string;
  ok?: boolean;
  err?: boolean;
  sessionId?: string | null;
}

export const EMPTY_PLAY_STATUS: PlayStatusMessage = { text: '' };

/** Hide a status pill that was emitted for a different session (e.g. "已发送" leaking into empty Chat). */
export function resolvePlayStatusForSession(
  status: PlayStatusMessage,
  activeSessionId: string | null | undefined
): PlayStatusMessage {
  if (!status.text) return EMPTY_PLAY_STATUS;
  if (status.sessionId !== undefined && status.sessionId !== (activeSessionId ?? null)) {
    return EMPTY_PLAY_STATUS;
  }
  return status;
}
