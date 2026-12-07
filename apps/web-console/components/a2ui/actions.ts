import { api } from '@/lib/api';
import type { A2uiDraft } from './draft-storage';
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

function isPlainModel(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  return !Array.isArray(value);
}

function readRawDrafts(data: unknown): Record<string, unknown> | undefined {
  const session = (data as { session?: { metadata?: { a2uiDrafts?: Record<string, unknown> } } } | null)?.session;
  return session?.metadata?.a2uiDrafts;
}

function toDraftEntry(raw: Partial<A2uiDraft> | undefined): A2uiDraft | undefined {
  if (!raw || typeof raw.dataRevision !== 'number') return undefined;
  if (!isPlainModel(raw.dataModel)) return undefined;
  const gen = typeof raw.generation === 'number' ? { generation: raw.generation } : {};
  return { dataRevision: raw.dataRevision, ...gen, dataModel: raw.dataModel };
}

function extractDraftEntry(data: unknown, surfaceId: string): A2uiDraft | undefined {
  const drafts = readRawDrafts(data);
  return toDraftEntry(drafts?.[surfaceId] as Partial<A2uiDraft> | undefined);
}

export async function fetchServerA2uiDraft(
  sessionId: string,
  surfaceId: string,
  signal?: AbortSignal
): Promise<A2uiDraft | undefined> {
  const data = await api(`/api/sessions/${encodeURIComponent(sessionId)}`, signal ? { signal } : {});
  return extractDraftEntry(data, surfaceId);
}
