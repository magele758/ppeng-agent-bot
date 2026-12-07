import { api } from '@/lib/api';
import type { ActionPayload, SurfaceDraftPayload } from './types';

export async function postA2uiAction(sessionId: string, payload: ActionPayload): Promise<void> {
  await api(`/api/sessions/${encodeURIComponent(sessionId)}/a2ui/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

export async function putA2uiDraft(
  sessionId: string,
  payload: SurfaceDraftPayload,
  signal?: AbortSignal
): Promise<void> {
  await api(`/api/sessions/${encodeURIComponent(sessionId)}/a2ui/draft`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    ...(signal ? { signal } : {})
  });
}
