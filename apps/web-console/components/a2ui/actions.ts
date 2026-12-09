import { api } from '@/lib/api';
import { A2UI_ACTION_SUBMITTED_EVENT } from '@/lib/goal-message-display';
import type { A2uiDraft } from './draft-storage';
import type { ActionPayload, SurfaceDraftPayload } from './types';

export interface PostA2uiActionResult {
  dataRevision?: number;
  assistantRevision?: number;
  generation?: number;
  dataModel?: Record<string, unknown>;
  latestSurface?: RemoteA2uiSurfaceSnapshot;
}

function matchesSurfaceId(entry: Record<string, unknown>, surfaceId: string): boolean {
  return entry.surfaceId === undefined || entry.surfaceId === surfaceId;
}

function readCommittedSurfaceMeta(data: unknown, surfaceId: string): Record<string, unknown> | undefined {
  const committed = isPlainModel(data) ? data.committedSurface : undefined;
  if (!isPlainModel(committed)) return undefined;
  return matchesSurfaceId(committed, surfaceId) ? committed : undefined;
}

function readPostedSurfaceMeta(data: unknown, surfaceId: string): Record<string, unknown> | undefined {
  const session = (data as { session?: { metadata?: { a2uiSurfaces?: Record<string, unknown> } } } | null)?.session;
  const entry = session?.metadata?.a2uiSurfaces?.[surfaceId];
  return isPlainModel(entry) ? entry : undefined;
}

function isModelContainer(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object';
}

function optModelField(raw: unknown): Pick<PostA2uiActionResult, 'dataModel'> {
  return isModelContainer(raw) ? { dataModel: raw } : {};
}

function readLatestPostSurface(data: unknown, surfaceId: string): RemoteA2uiSurfaceSnapshot | undefined {
  const explicit = isPlainModel(data) ? toSurfaceSnapshot(data.latestSurface) : undefined;
  if (explicit) return explicit;
  return toSurfaceSnapshot(readPostedSurfaceMeta(data, surfaceId));
}

function optAssistantRev(raw: Record<string, unknown> | undefined): { assistantRevision?: number } {
  return typeof raw?.assistantRevision === 'number' ? { assistantRevision: raw.assistantRevision } : {};
}

export function extractPostResult(data: unknown, surfaceId: string): PostA2uiActionResult {
  const meta = readCommittedSurfaceMeta(data, surfaceId) ?? readPostedSurfaceMeta(data, surfaceId);
  const rev = typeof meta?.dataRevision === 'number' ? { dataRevision: meta.dataRevision } : {};
  const gen = typeof meta?.generation === 'number' ? { generation: meta.generation } : {};
  const latest = readLatestPostSurface(data, surfaceId);
  const latestField = latest ? { latestSurface: latest } : {};
  return { ...rev, ...optAssistantRev(meta), ...gen, ...optModelField(meta?.dataModel), ...latestField };
}

export async function postA2uiAction(sessionId: string, payload: ActionPayload): Promise<PostA2uiActionResult> {
  const data = await api(`/api/sessions/${encodeURIComponent(sessionId)}/a2ui/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(A2UI_ACTION_SUBMITTED_EVENT, {
      detail: { sessionId, surfaceId: payload.surfaceId, name: payload.name }
    }));
  }
  return extractPostResult(data, payload.surfaceId);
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

export interface RemoteA2uiSurfaceSnapshot {
  dataRevision: number;
  assistantRevision?: number;
  generation: number;
  dataModel: Record<string, unknown>;
}

export interface RemoteA2uiState {
  draft?: A2uiDraft;
  surface?: RemoteA2uiSurfaceSnapshot;
}

function isPlainModel(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  return !Array.isArray(value);
}

function readLegacyDrafts(data: unknown): Record<string, unknown> | undefined {
  const session = (data as { session?: { metadata?: { a2uiDrafts?: Record<string, unknown> } } } | null)?.session;
  return session?.metadata?.a2uiDrafts;
}

function readDirectDraft(data: unknown, surfaceId: string): unknown {
  const rec = isPlainModel(data) ? data : undefined;
  if (rec && 'draft' in rec) return rec.draft;
  const map = isPlainModel(rec?.drafts) ? rec.drafts : readLegacyDrafts(data);
  return map?.[surfaceId];
}

function toDraftEntry(raw: Partial<A2uiDraft> | undefined): A2uiDraft | undefined {
  if (!raw || typeof raw.dataRevision !== 'number') return undefined;
  if (!isPlainModel(raw.dataModel)) return undefined;
  const gen = typeof raw.generation === 'number' ? { generation: raw.generation } : {};
  return { dataRevision: raw.dataRevision, ...gen, dataModel: raw.dataModel };
}

function toSurfaceSnapshot(raw: unknown): RemoteA2uiSurfaceSnapshot | undefined {
  if (!isPlainModel(raw) || typeof raw.dataRevision !== 'number') return undefined;
  if (!isModelContainer(raw.dataModel)) return undefined;
  const generation = typeof raw.generation === 'number' ? raw.generation : 0;
  return { dataRevision: raw.dataRevision, ...optAssistantRev(raw), generation, dataModel: raw.dataModel };
}

function extractDraftEntry(data: unknown, surfaceId: string): A2uiDraft | undefined {
  return toDraftEntry(readDirectDraft(data, surfaceId) as Partial<A2uiDraft> | undefined);
}

function extractSurfaceSnapshot(data: unknown): RemoteA2uiSurfaceSnapshot | undefined {
  return isPlainModel(data) ? toSurfaceSnapshot(data.surface) : undefined;
}

function draftQueryUrl(sessionId: string, surfaceId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/a2ui/draft?surfaceId=${encodeURIComponent(surfaceId)}`;
}

export async function fetchServerA2uiState(
  sessionId: string,
  surfaceId: string,
  signal?: AbortSignal
): Promise<RemoteA2uiState> {
  const data = await api(draftQueryUrl(sessionId, surfaceId), signal ? { signal } : {});
  return { draft: extractDraftEntry(data, surfaceId), surface: extractSurfaceSnapshot(data) };
}

export async function fetchServerA2uiDraft(
  sessionId: string,
  surfaceId: string,
  signal?: AbortSignal
): Promise<A2uiDraft | undefined> {
  const state = await fetchServerA2uiState(sessionId, surfaceId, signal);
  return state.draft;
}
