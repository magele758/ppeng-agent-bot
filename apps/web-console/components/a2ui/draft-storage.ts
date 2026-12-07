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

const utf8 = new TextEncoder();

function jsonUtf8Bytes(value: unknown): number {
  const encoded = JSON.stringify(value);
  return encoded === undefined ? Infinity : utf8.encode(encoded).length;
}

function isNonEmptyPrunedObject(raw: unknown, fitted: unknown): boolean {
  if (!isRecord(raw) || !isRecord(fitted)) return false;
  return Object.keys(raw).length > 0 && Object.keys(fitted).length === 0;
}

function fitEntryValue(
  out: Record<string, unknown>,
  key: string,
  value: unknown,
  maxBytes: number,
  wrap: (node: Record<string, unknown>) => Record<string, unknown>
): unknown {
  if (!isRecord(value)) return value;
  return fitNestedRecord(value, maxBytes, (child) => wrap({ ...out, [key]: child }));
}

function fitNestedRecord(
  current: Record<string, unknown>,
  maxBytes: number,
  wrap: (node: Record<string, unknown>) => Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(current)) {
    const nextVal = fitEntryValue(out, key, value, maxBytes, wrap);
    if (isNonEmptyPrunedObject(value, nextVal)) continue;
    const candidate = { ...out, [key]: nextVal };
    if (jsonUtf8Bytes(wrap(candidate)) <= maxBytes) out[key] = nextVal;
  }
  return out;
}

/** Keep valid leaf fields while the serialized snapshot stays within `maxBytes`. */
export function boundClientFormState(
  dataModel: Record<string, unknown>,
  maxBytes = FORM_STATE_MAX_BYTES
): Record<string, unknown> {
  return fitNestedRecord(dataModel, maxBytes, (node) => node);
}
