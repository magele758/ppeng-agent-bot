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
    const rel = record.localRelPath;
    const shared = rel ? this.sharedPathCount(rel, record.id) : 0;
    this.db.prepare(`DELETE FROM media_derivations WHERE id = ?`).run(record.id);
    if (!rel || shared > 0) return;
    const abs = resolveInside(stateDir, rel);
    if (!abs || !existsSync(abs)) return;
    try {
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
