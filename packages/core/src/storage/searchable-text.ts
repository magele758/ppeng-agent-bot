/**
 * Engine-neutral searchable plain-text extractor for session message parts.
 *
 * Shared by SQLite (`v44` `session_messages.search_text` -> `session_history_fts`)
 * and PostgreSQL 18 (`search_text` -> `pg_trgm` GIN index).
 *
 * Matches the exact fields scanned by SQLite `json_extract(part.value, '$.text')`
 * and `json_extract(part.value, '$.content')` while stripping JSON punctuation,
 * tool-call arguments, and binary/image payloads so trigram indexes stay lean
 * and verbatim for both ASCII and CJK queries.
 */

export interface SearchTextBackfillResult {
  scanned: number;
  updated: number;
  remaining: number;
}

/** Bound a backfill page to 1..5000. Missing or non-finite values use 500. */
export function clampSearchTextBatchSize(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 500;
  const size = Math.trunc(value);
  if (size < 1) return 1;
  if (size > 5000) return 5000;
  return size;
}

function appendScalarOrJson(out: string[], value: unknown, allowObjectJson: boolean): void {
  if (typeof value === 'string') {
    if (value.length > 0) out.push(value);
    return;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    out.push(String(value));
    return;
  }
  if (allowObjectJson && value !== null && typeof value === 'object') {
    const encoded = JSON.stringify(value);
    if (encoded) out.push(encoded);
  }
}

export function extractSearchableText(parts: readonly unknown[] | string | null | undefined): string {
  if (parts == null) return '';
  let list: readonly unknown[];
  if (typeof parts === 'string') {
    if (parts.length === 0) return '';
    try {
      const parsed = JSON.parse(parts) as unknown;
      if (!Array.isArray(parsed)) return parts;
      list = parsed;
    } catch {
      return parts;
    }
  } else {
    list = parts;
  }

  const chunks: string[] = [];
  for (const part of list) {
    if (!part || typeof part !== 'object') continue;
    const rec = part as Record<string, unknown>;
    appendScalarOrJson(chunks, rec.text, false);
    appendScalarOrJson(chunks, rec.content, true);
  }
  return chunks.join('\n');
}
