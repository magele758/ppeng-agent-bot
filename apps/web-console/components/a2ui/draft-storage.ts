/**
 * Pure helpers for unsubmitted A2UI form drafts (browser localStorage mirror
 * of the server draft). A draft is only valid for the exact `dataRevision` it
 * was typed against; a newer server revision always wins.
 */

export interface A2uiDraft {
  dataRevision: number;
  dataModel: Record<string, unknown>;
}

export const FORM_STATE_MAX_BYTES = 8192;

export function draftStorageKey(sessionId: string, surfaceId: string): string {
  return `a2ui.draft:${sessionId}:${surfaceId}`;
}

function browserStorage(): Storage | undefined {
  return typeof localStorage === 'undefined' ? undefined : localStorage;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseDraft(raw: string | null | undefined): A2uiDraft | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<A2uiDraft>;
    const ok = typeof parsed.dataRevision === 'number' && isRecord(parsed.dataModel);
    return ok ? (parsed as A2uiDraft) : undefined;
  } catch {
    return undefined;
  }
}

export function readLocalA2uiDraft(sessionId: string, surfaceId: string): A2uiDraft | undefined {
  try {
    return parseDraft(browserStorage()?.getItem(draftStorageKey(sessionId, surfaceId)));
  } catch {
    return undefined;
  }
}

export function writeLocalA2uiDraft(
  sessionId: string,
  surfaceId: string,
  dataRevision: number,
  dataModel: Record<string, unknown>
): void {
  try {
    browserStorage()?.setItem(draftStorageKey(sessionId, surfaceId), JSON.stringify({ dataRevision, dataModel }));
  } catch {
    // Quota / privacy mode: the server draft still covers the refresh case.
  }
}

export function clearLocalA2uiDraft(sessionId: string, surfaceId: string): void {
  try {
    browserStorage()?.removeItem(draftStorageKey(sessionId, surfaceId));
  } catch {
    // Best-effort cleanup only.
  }
}

function draftModelFor(draft: A2uiDraft | undefined, dataRevision: number): Record<string, unknown> | undefined {
  return draft && draft.dataRevision === dataRevision ? draft.dataModel : undefined;
}

/**
 * Pick the data model to render: a draft typed against the current revision,
 * otherwise the (newer) server state. Stale drafts are dropped.
 */
export function resolveSurfaceDataModel(
  stateDataModel: Record<string, unknown>,
  dataRevision: number,
  localDraft?: A2uiDraft,
  serverDraft?: A2uiDraft
): Record<string, unknown> {
  return draftModelFor(localDraft, dataRevision) ?? draftModelFor(serverDraft, dataRevision) ?? stateDataModel;
}

function entryBytes(key: string, value: unknown): number {
  return JSON.stringify(key).length + (JSON.stringify(value) ?? '').length + 2;
}

/** Keep top-level fields while the serialized snapshot stays within `maxBytes`. */
export function boundClientFormState(
  dataModel: Record<string, unknown>,
  maxBytes = FORM_STATE_MAX_BYTES
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let used = 2;
  for (const [key, value] of Object.entries(dataModel)) {
    const cost = entryBytes(key, value);
    if (used + cost > maxBytes) continue;
    out[key] = value;
    used += cost;
  }
  return out;
}
