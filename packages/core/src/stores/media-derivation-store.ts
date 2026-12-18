import { createHash } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createId, nowIso } from '../id.js';
import type { MediaDerivationKind, MediaDerivationRecord } from '../media/types.js';
import { optionalString } from './storage-helpers.js';

const DERIVATION_KINDS = new Set<MediaDerivationKind>([
  'image_normalized',
  'audio_stt',
  'video_bundle',
  'gemini_file'
]);

export interface MediaDerivationEviction {
  removed: number;
  freedBytes: number;
}

/**
 * Idempotent auxiliary table. Not a schema version: callers must keep
 * `LATEST_SCHEMA_VERSION` unchanged so snapshot pins stay valid.
 */
export function ensureMediaDerivationSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS media_derivations (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      sha256 TEXT NOT NULL,
      kind TEXT NOT NULL,
      variant_key TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      local_rel_path TEXT,
      size_bytes INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      last_accessed_at TEXT NOT NULL,
      expires_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_media_derivations_sha_kind_variant
      ON media_derivations(sha256, kind, variant_key);
    CREATE INDEX IF NOT EXISTS idx_media_derivations_session
      ON media_derivations(session_id, last_accessed_at);
    CREATE INDEX IF NOT EXISTS idx_media_derivations_expires
      ON media_derivations(expires_at);
  `);
}

function resolveInside(stateDir: string, rel: string): string | undefined {
  if (!rel || isAbsolute(rel)) return undefined;
  const root = resolve(stateDir);
  const abs = resolve(root, rel);
  const relToRoot = relative(root, abs);
  if (relToRoot === '..' || relToRoot.startsWith(`..${sep}`) || isAbsolute(relToRoot)) return undefined;
  return abs;
}

type FrameCandidate = {
  rel: string;
  /** Image asset ids whose image_assets.local_rel_path is this relative path. */
  assetIds: string[];
};

type RemainingDiskRefs = {
  /** False when remaining rows could not be read. Keep files rather than guess. */
  readable: boolean;
  localRelPaths: Set<string>;
  framePaths: Set<string>;
  assetIds: Set<string>;
};

function parsePayloadObject(json: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function pushNonEmptyString(out: string[], value: unknown): void {
  if (typeof value === 'string' && value.length > 0) out.push(value);
}

function readStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) pushNonEmptyString(out, item);
  return out;
}

function bundleAssetIds(payload: Record<string, unknown>): string[] {
  const ids: string[] = [];
  pushNonEmptyString(ids, payload.posterImageAssetId);
  if (!Array.isArray(payload.keyframes)) return ids;
  for (const frame of payload.keyframes) {
    if (!frame || typeof frame !== 'object') continue;
    pushNonEmptyString(ids, (frame as { imageAssetId?: unknown }).imageAssetId);
  }
  return ids;
}

function addFramePath(byPath: Map<string, Set<string>>, rel: string, assetId?: string): void {
  if (!rel) return;
  let ids = byPath.get(rel);
  if (!ids) {
    ids = new Set<string>();
    byPath.set(rel, ids);
  }
  if (assetId) ids.add(assetId);
}

function isFrameCandidate(frames: FrameCandidate[], rel: string | undefined): boolean {
  if (!rel) return false;
  return frames.some((frame) => frame.rel === rel);
}

function frameRetained(frame: FrameCandidate, refs: RemainingDiskRefs): boolean {
  if (!refs.readable) return true;
  if (refs.localRelPaths.has(frame.rel)) return true;
  if (refs.framePaths.has(frame.rel)) return true;
  for (const id of frame.assetIds) {
    if (refs.assetIds.has(id)) return true;
  }
  return false;
}

function collectDiskRef(
  refs: RemainingDiskRefs,
  row: { kind?: unknown; payload_json?: unknown; local_rel_path?: unknown }
): void {
  if (typeof row.local_rel_path === 'string' && row.local_rel_path.length > 0) {
    refs.localRelPaths.add(row.local_rel_path);
  }
  if (row.kind !== 'video_bundle' || typeof row.payload_json !== 'string') return;
  const payload = parsePayloadObject(row.payload_json);
  if (!payload) return;
  for (const rel of readStringList(payload.derivedFrameRelPaths)) refs.framePaths.add(rel);
  for (const id of bundleAssetIds(payload)) refs.assetIds.add(id);
}

export class MediaDerivationStore {
  constructor(private readonly db: DatabaseSync) {}

  get(sha256: string, kind: MediaDerivationKind, variantKey: string): MediaDerivationRecord | undefined {
    const record = this.selectOne(sha256, kind, variantKey);
    if (!record || this.isExpired(record)) return undefined;
    const lastAccessedAt = this.touchStamp(record.lastAccessedAt);
    this.db.prepare(`UPDATE media_derivations SET last_accessed_at = ? WHERE id = ?`).run(lastAccessedAt, record.id);
    return { ...record, lastAccessedAt };
  }

  upsert(record: MediaDerivationRecord): MediaDerivationRecord {
    this.assertRecord(record);
    const id = record.id || createId('mdrv');
    const createdAt = record.createdAt || nowIso();
    const lastAccessedAt = this.touchStamp();
    this.db
      .prepare(
        `
      INSERT INTO media_derivations (
        id, session_id, sha256, kind, variant_key, payload_json, local_rel_path, size_bytes,
        created_at, last_accessed_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(sha256, kind, variant_key) DO UPDATE SET
        session_id = COALESCE(excluded.session_id, media_derivations.session_id),
        payload_json = excluded.payload_json,
        local_rel_path = excluded.local_rel_path,
        size_bytes = excluded.size_bytes,
        last_accessed_at = excluded.last_accessed_at,
        expires_at = excluded.expires_at
    `
      )
      .run(
        id,
        record.sessionId ?? null,
        record.sha256,
        record.kind,
        record.variantKey,
        record.payloadJson,
        record.localRelPath ?? null,
        Math.max(0, Math.floor(record.sizeBytes)),
        createdAt,
        lastAccessedAt,
        record.expiresAt ?? null
      );
    const stored = this.selectOne(record.sha256, record.kind, record.variantKey);
    if (!stored) throw new Error('media derivation upsert failed');
    return stored;
  }

  listBySession(sessionId: string): MediaDerivationRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM media_derivations WHERE session_id = ? ORDER BY created_at ASC, id ASC`
      )
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapRow(row));
  }

  /** Content fingerprint. Access touches do not change it. */
  latestRevisionForSession(sessionId: string): string {
    const rows = this.listBySession(sessionId);
    if (rows.length === 0) return '0';
    const basis = rows
      .map((row) =>
        [
          row.id,
          row.sha256,
          row.kind,
          row.variantKey,
          row.payloadJson,
          String(row.sizeBytes),
          row.localRelPath ?? '',
          row.expiresAt ?? '',
          row.createdAt
        ].join('\u001f')
      )
      .sort()
      .join('\n');
    return createHash('sha256').update(basis).digest('hex');
  }

  evictSessionLru(sessionId: string, maxBytes: number, stateDir: string): MediaDerivationEviction {
    const cap = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0;
    const rows = this.db
      .prepare(
        `SELECT * FROM media_derivations WHERE session_id = ? ORDER BY last_accessed_at ASC, created_at ASC, id ASC`
      )
      .all(sessionId) as Array<Record<string, unknown>>;
    let total = 0;
    const records = rows.map((row) => {
      const record = this.mapRow(row);
      total += record.sizeBytes;
      return record;
    });
    let removed = 0;
    let freedBytes = 0;
    for (const record of records) {
      if (total <= cap) break;
      this.removeRecord(record, stateDir);
      total -= record.sizeBytes;
      removed += 1;
      freedBytes += record.sizeBytes;
    }
    return { removed, freedBytes };
  }

  pruneExpired(stateDir: string, nowMs = Date.now()): { removed: number } {
    const cutoff = new Date(nowMs).toISOString();
    const rows = this.db
      .prepare(`SELECT * FROM media_derivations WHERE expires_at IS NOT NULL AND expires_at <= ?`)
      .all(cutoff) as Array<Record<string, unknown>>;
    for (const row of rows) this.removeRecord(this.mapRow(row), stateDir);
    return { removed: rows.length };
  }

  private selectOne(
    sha256: string,
    kind: MediaDerivationKind,
    variantKey: string
  ): MediaDerivationRecord | undefined {
    const row = this.db
      .prepare(`SELECT * FROM media_derivations WHERE sha256 = ? AND kind = ? AND variant_key = ?`)
      .get(sha256, kind, variantKey) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : undefined;
  }

  private isExpired(record: MediaDerivationRecord, now = Date.now()): boolean {
    if (!record.expiresAt) return false;
    const expires = Date.parse(record.expiresAt);
    return !Number.isFinite(expires) || expires <= now;
  }

  private latestStampMs(): number {
    const row = this.db.prepare(`SELECT MAX(last_accessed_at) AS t FROM media_derivations`).get() as
      | { t?: string | null }
      | undefined;
    const parsed = row?.t ? Date.parse(row.t) : Number.NaN;
    return Number.isFinite(parsed) ? parsed : 0;
  }

  private touchStamp(current?: string): string {
    const now = Date.now();
    const prev = current ? Date.parse(current) : 0;
    const prevMs = Number.isFinite(prev) ? prev : 0;
    const latest = this.latestStampMs();
    const floor = Math.max(now, prevMs, latest);
    const next = floor > prevMs && floor > latest ? floor : floor + 1;
    return new Date(next).toISOString();
  }

  private removeRecord(record: MediaDerivationRecord, stateDir: string): void {
    const frames = this.videoFrameCandidates(record);
    const rel = record.localRelPath;
    const shared = rel ? this.sharedPathCount(rel, record.id) : 0;
    this.db.prepare(`DELETE FROM media_derivations WHERE id = ?`).run(record.id);
    // A frame path that is also localRelPath is removed only by the post-delete
    // reference check, so a payload-shared frame survives the sidecar unlink.
    if (!isFrameCandidate(frames, rel)) this.unlinkUnsharedSidecar(stateDir, rel, shared);
    this.unlinkUnreferencedFrames(stateDir, frames);
  }

  private videoFrameCandidates(record: MediaDerivationRecord): FrameCandidate[] {
    if (record.kind !== 'video_bundle') return [];
    try {
      return this.collectVideoFrameCandidates(record);
    } catch {
      return [];
    }
  }

  private collectVideoFrameCandidates(record: MediaDerivationRecord): FrameCandidate[] {
    if (typeof record.payloadJson !== 'string') return [];
    const payload = parsePayloadObject(record.payloadJson);
    if (!payload) return [];
    const byPath = new Map<string, Set<string>>();
    for (const rel of readStringList(payload.derivedFrameRelPaths)) addFramePath(byPath, rel);
    const relByAsset = this.imageAssetRelPaths(bundleAssetIds(payload));
    for (const [assetId, rel] of relByAsset) addFramePath(byPath, rel, assetId);
    return [...byPath.entries()].map(([rel, ids]) => ({ rel, assetIds: [...ids] }));
  }

  /** Best-effort. Only `source_type = 'derived'` rows are eligible for LRU frame cleanup. */
  private imageAssetRelPaths(ids: readonly string[]): Map<string, string> {
    const found = new Map<string, string>();
    const unique = [...new Set(ids)];
    if (unique.length === 0) return found;
    if (!this.hasTable('image_assets')) return found;
    try {
      const stmt = this.db.prepare(`SELECT local_rel_path, source_type FROM image_assets WHERE id = ?`);
      for (const id of unique) {
        const row = stmt.get(id) as { local_rel_path?: unknown; source_type?: unknown } | undefined;
        if (row?.source_type !== 'derived') continue;
        if (typeof row.local_rel_path === 'string' && row.local_rel_path.length > 0) {
          found.set(id, row.local_rel_path);
        }
      }
    } catch {
      // Query failed: keep existing assets intact rather than guessing.
    }
    return found;
  }

  private hasTable(name: string): boolean {
    try {
      const row = this.db
        .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?`)
        .get(name) as { ok?: number } | undefined;
      return row?.ok === 1;
    } catch {
      return false;
    }
  }

  private unlinkUnsharedSidecar(stateDir: string, rel: string | undefined, shared: number): void {
    if (!rel || shared > 0) return;
    const abs = resolveInside(stateDir, rel);
    if (!abs) return;
    this.unlinkAbs(abs);
  }

  private unlinkUnreferencedFrames(stateDir: string, frames: FrameCandidate[]): void {
    const pending: Array<{ frame: FrameCandidate; abs: string }> = [];
    for (const frame of frames) {
      const abs = resolveInside(stateDir, frame.rel);
      if (abs) pending.push({ frame, abs });
    }
    if (pending.length === 0) return;
    const refs = this.remainingDiskRefs();
    for (const item of pending) {
      if (frameRetained(item.frame, refs)) continue;
      if (this.isFrameProtectedBySessionTables(item.frame)) continue;
      if (!this.deleteDerivedImageAssets(item.frame)) continue;
      this.unlinkAbs(item.abs);
    }
  }

  /** Protect user-uploaded or message/attachment/session-referenced images from video LRU cleanup. */
  private isFrameProtectedBySessionTables(frame: FrameCandidate): boolean {
    try {
      const candidateIds = this.collectDerivedCandidateIds(frame);
      if (!candidateIds) return true;
      if (this.isReferencedByAttachments(frame.rel, candidateIds)) return true;
      if (this.isReferencedByTable('session_messages', 'parts_json', candidateIds)) return true;
      return this.isReferencedByTable('sessions', `COALESCE(metadata_json, '')`, candidateIds);
    } catch {
      // Fail-safe: never delete a file if protection lookup errors.
      return true;
    }
  }

  /** Returns null when a non-derived image asset owns this path (must stay protected). */
  private collectDerivedCandidateIds(frame: FrameCandidate): string[] | null {
    const ids = new Set<string>(frame.assetIds);
    if (!this.hasTable('image_assets')) return [...ids];
    const rows = this.db
      .prepare(`SELECT id, source_type FROM image_assets WHERE local_rel_path = ?`)
      .all(frame.rel) as Array<{ id?: unknown; source_type?: unknown }>;
    for (const row of rows) {
      if (row.source_type !== 'derived') return null;
      if (typeof row.id === 'string' && row.id) ids.add(row.id);
    }
    return [...ids];
  }

  private isReferencedByAttachments(rel: string, ids: readonly string[]): boolean {
    if (!this.hasTable('attachments')) return false;
    const byPath = this.db
      .prepare(`SELECT 1 AS ok FROM attachments WHERE local_rel_path = ? LIMIT 1`)
      .get(rel) as { ok?: number } | undefined;
    if (byPath?.ok === 1) return true;
    const stmt = this.db.prepare(`SELECT 1 AS ok FROM attachments WHERE image_asset_id = ? LIMIT 1`);
    return ids.some((id) => (stmt.get(id) as { ok?: number } | undefined)?.ok === 1);
  }

  private isReferencedByTable(table: 'session_messages' | 'sessions', expr: string, ids: readonly string[]): boolean {
    if (ids.length === 0 || !this.hasTable(table)) return false;
    const stmt = this.db.prepare(`SELECT 1 AS ok FROM ${table} WHERE instr(${expr}, ?) > 0 LIMIT 1`);
    return ids.some((id) => (stmt.get(id) as { ok?: number } | undefined)?.ok === 1);
  }

  /** Delete unreferenced derived image_assets rows before unlinking so no dangling asset row survives. */
  private deleteDerivedImageAssets(frame: FrameCandidate): boolean {
    if (!this.hasTable('image_assets')) return true;
    try {
      this.db.prepare(`DELETE FROM image_assets WHERE local_rel_path = ? AND source_type = 'derived'`).run(frame.rel);
      const remaining = this.db
        .prepare(`SELECT COUNT(*) AS n FROM image_assets WHERE local_rel_path = ?`)
        .get(frame.rel) as { n?: number } | undefined;
      return (remaining?.n ?? 0) === 0;
    } catch {
      return false;
    }
  }

  private remainingDiskRefs(): RemainingDiskRefs {
    const refs: RemainingDiskRefs = {
      readable: true,
      localRelPaths: new Set(),
      framePaths: new Set(),
      assetIds: new Set()
    };
    try {
      const rows = this.db
        .prepare(`SELECT kind, payload_json, local_rel_path FROM media_derivations`)
        .all() as Array<{ kind?: unknown; payload_json?: unknown; local_rel_path?: unknown }>;
      for (const row of rows) collectDiskRef(refs, row);
    } catch {
      refs.readable = false;
    }
    return refs;
  }

  private unlinkAbs(abs: string): void {
    try {
      if (!existsSync(abs)) return;
      unlinkSync(abs);
    } catch {
      // Row is already gone. A leftover sidecar is preferable to aborting eviction.
    }
  }

  private sharedPathCount(rel: string, selfId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM media_derivations WHERE local_rel_path = ? AND id <> ?`)
      .get(rel, selfId) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  private assertRecord(record: MediaDerivationRecord): void {
    if (!record.sha256 || !record.variantKey || !DERIVATION_KINDS.has(record.kind)) {
      throw new Error('media derivation identity is required');
    }
    if (typeof record.payloadJson !== 'string') {
      throw new Error('media derivation payload_json must be a string');
    }
  }

  private mapRow(row: Record<string, unknown>): MediaDerivationRecord {
    return {
      id: String(row.id),
      sessionId: optionalString(row.session_id),
      sha256: String(row.sha256),
      kind: String(row.kind) as MediaDerivationKind,
      variantKey: String(row.variant_key),
      payloadJson: String(row.payload_json),
      localRelPath: optionalString(row.local_rel_path),
      sizeBytes: Number(row.size_bytes),
      createdAt: String(row.created_at),
      lastAccessedAt: String(row.last_accessed_at),
      expiresAt: optionalString(row.expires_at)
    };
  }
}
