import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { createId, nowIso } from '../id.js';
import {
  contextSnapshotFingerprint,
  orderContextSnapshots,
  parseContextSnapshotBlocks,
  type ContextSnapshot,
  type ContextSnapshotBlobResolver,
  type ContextSnapshotBlock
} from './context-snapshots.js';

/** Minimum block text length (chars) to store deduplicated in context_snapshot_blobs. */
export const SNAPSHOT_BLOB_MIN_CHARS = 2048;

/** Snapshots kept per session; RAW_AGENT_CONTEXT_SNAPSHOT_LIMIT (1-10000, read at startup) overrides. */
const CONTEXT_SNAPSHOT_LIMIT = (() => {
  const v = Number(process.env['RAW_AGENT_CONTEXT_SNAPSHOT_LIMIT']);
  return Number.isFinite(v) && v >= 1 && v <= 10_000 ? Math.floor(v) : 50;
})();

export function contextSnapshotRetentionLimit(): number {
  return CONTEXT_SNAPSHOT_LIMIT;
}

/** Sessions whose latest-row fingerprint digest stays in memory (LRU). */
const FINGERPRINT_CACHE_LIMIT = 512;

interface SnapshotHead {
  id: string;
  session_id: string;
  turn_index: number;
  created_at: string;
}

interface SnapshotRow extends SnapshotHead {
  blocks_json: string;
}

interface SerializedBlobBlock {
  id: string;
  kind: string;
  label: string;
  tokens: number;
  textRef: string;
  chars: number;
  pinned: boolean;
  disposition: ContextSnapshotBlock['disposition'];
}

type SerializedSnapshotBlock = ContextSnapshotBlock | SerializedBlobBlock;

function toSnapshot(row: SnapshotRow, resolveBlob?: ContextSnapshotBlobResolver): ContextSnapshot {
  return {
    id: row.id,
    sessionId: row.session_id,
    turn: row.turn_index,
    createdAt: row.created_at,
    blocks: parseContextSnapshotBlocks(row.blocks_json, resolveBlob)
  };
}

function fingerprintDigest(blocks: readonly ContextSnapshotBlock[]): string {
  return createHash('sha1').update(contextSnapshotFingerprint(blocks)).digest('hex');
}

function blobSha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function dehydrateBlocks(blocks: readonly ContextSnapshotBlock[]): {
  serialized: SerializedSnapshotBlock[];
  blobs: Map<string, string>;
} {
  const blobs = new Map<string, string>();
  const serialized: SerializedSnapshotBlock[] = blocks.map((block) => {
    const text = typeof block.text === 'string' ? block.text : '';
    if (text.length < SNAPSHOT_BLOB_MIN_CHARS) return block;
    const digest = blobSha256(text);
    blobs.set(digest, text);
    return {
      id: block.id,
      kind: block.kind,
      label: block.label,
      tokens: block.tokens,
      textRef: digest,
      chars: text.length,
      pinned: block.pinned,
      disposition: block.disposition
    };
  });
  return { serialized, blobs };
}

export class ContextSnapshotStore {
  /**
   * Latest row id -> fingerprint digest. Dedupe runs on every prepared model
   * request; without this it re-read, re-parsed and re-fingerprinted the whole
   * stored latest snapshot each time, on the daemon event loop.
   */
  private readonly latest = new Map<string, { id: string; digest: string }>();
  private blobTablesPresent: boolean | undefined;

  constructor(private readonly db: DatabaseSync) {}

  private hasBlobTables(): boolean {
    if (this.blobTablesPresent !== undefined) return this.blobTablesPresent;
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM sqlite_master
         WHERE type = 'table'
           AND name IN ('context_snapshot_blobs', 'context_snapshot_blob_refs')`
      )
      .get() as { count?: number } | undefined;
    this.blobTablesPresent = Number(row?.count ?? 0) === 2;
    return this.blobTablesPresent;
  }

  private createBlobResolver(): ContextSnapshotBlobResolver | undefined {
    if (!this.hasBlobTables()) return undefined;
    const cache = new Map<string, string | undefined>();
    const stmt = this.db.prepare('SELECT content FROM context_snapshot_blobs WHERE digest = ?');
    return (digest: string): string | undefined => {
      if (cache.has(digest)) return cache.get(digest);
      const row = stmt.get(digest) as { content?: string } | undefined;
      const content = typeof row?.content === 'string' ? row.content : undefined;
      cache.set(digest, content);
      return content;
    };
  }

  private remember(sessionId: string, id: string, digest: string): void {
    this.latest.delete(sessionId);
    this.latest.set(sessionId, { id, digest });
    if (this.latest.size > FINGERPRINT_CACHE_LIMIT) {
      const oldest = this.latest.keys().next().value;
      if (oldest !== undefined) this.latest.delete(oldest);
    }
  }

  private blocksJson(id: string): string {
    const row = this.db.prepare('SELECT blocks_json FROM context_stack_snapshots WHERE id = ?').get(id) as
      | { blocks_json: string }
      | undefined;
    return row?.blocks_json ?? '[]';
  }

  private latestDigest(head: SnapshotHead): string {
    const cached = this.latest.get(head.session_id);
    if (cached && cached.id === head.id) return cached.digest;
    const resolveBlob = this.createBlobResolver();
    const digest = fingerprintDigest(parseContextSnapshotBlocks(this.blocksJson(head.id), resolveBlob));
    this.remember(head.session_id, head.id, digest);
    return digest;
  }

  private lazySnapshot(head: SnapshotHead): ContextSnapshot {
    const store = this;
    // Stored blocks are only parsed if a caller reads them; the prepare path never does.
    let parsed: ContextSnapshotBlock[] | undefined;
    return {
      id: head.id,
      sessionId: head.session_id,
      turn: head.turn_index,
      createdAt: head.created_at,
      get blocks(): ContextSnapshotBlock[] {
        parsed ??= parseContextSnapshotBlocks(store.blocksJson(head.id), store.createBlobResolver());
        return parsed;
      }
    } as ContextSnapshot;
  }

  private insertSnapshotRow(head: SnapshotHead, blocksJson: string): void {
    this.db
      .prepare(
        `INSERT INTO context_stack_snapshots (id, session_id, turn_index, created_at, blocks_json)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(head.id, head.session_id, head.turn_index, head.created_at, blocksJson);
  }

  private insertBlobs(blobs: Map<string, string>, createdAt: string): void {
    if (blobs.size === 0) return;
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO context_snapshot_blobs (digest, content, created_at)
       VALUES (?, ?, ?)`
    );
    for (const [digest, content] of blobs) {
      stmt.run(digest, content, createdAt);
    }
  }

  private insertBlobRefs(snapshotId: string, digests: Iterable<string>): void {
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO context_snapshot_blob_refs (snapshot_id, digest)
       VALUES (?, ?)`
    );
    for (const digest of digests) {
      stmt.run(snapshotId, digest);
    }
  }

  private writeBlobsAndSnapshot(
    head: SnapshotHead,
    blocks: readonly ContextSnapshotBlock[]
  ): ContextSnapshotBlock[] {
    if (!this.hasBlobTables()) {
      const blocksJson = JSON.stringify(blocks);
      this.insertSnapshotRow(head, blocksJson);
      return parseContextSnapshotBlocks(blocksJson);
    }
    const { serialized, blobs } = dehydrateBlocks(blocks);
    this.insertBlobs(blobs, head.created_at);
    this.insertSnapshotRow(head, JSON.stringify(serialized));
    if (blobs.size > 0) this.insertBlobRefs(head.id, blobs.keys());
    return parseContextSnapshotBlocks(serialized, blobs.size > 0 ? (d) => blobs.get(d) : undefined);
  }

  private pruneOldSnapshots(sessionId: string): void {
    // Prune oldest rows beyond CONTEXT_SNAPSHOT_LIMIT within the same transaction
    this.db
      .prepare(
        `DELETE FROM context_stack_snapshots
         WHERE session_id = ?
           AND id NOT IN (
             SELECT id FROM context_stack_snapshots
             WHERE session_id = ?
             ORDER BY turn_index DESC, created_at DESC, id DESC
             LIMIT ?
           )`
      )
      .run(sessionId, sessionId, CONTEXT_SNAPSHOT_LIMIT);
  }

  append(sessionId: string, blocks: readonly ContextSnapshotBlock[]): { snapshot: ContextSnapshot; created: boolean } {
    const digest = fingerprintDigest(blocks);
    const sp = `ctxsnap_${sessionId.replace(/[^a-z0-9]/gi, '_')}`;
    this.db.exec(`SAVEPOINT "${sp}"`);
    try {
      const latest = this.db
        .prepare(
          `SELECT id, session_id, turn_index, created_at
           FROM context_stack_snapshots
           WHERE session_id = ?
           ORDER BY turn_index DESC, created_at DESC, id DESC
           LIMIT 1`
        )
        .get(sessionId) as SnapshotHead | undefined;
      if (latest && this.latestDigest(latest) === digest) {
        this.db.exec(`RELEASE "${sp}"`);
        return { snapshot: this.lazySnapshot(latest), created: false };
      }
      const head: SnapshotHead = {
        id: createId('ctxsnap'),
        session_id: sessionId,
        turn_index: (latest?.turn_index ?? 0) + 1,
        created_at: nowIso()
      };
      const hydratedBlocks = this.writeBlobsAndSnapshot(head, blocks);
      this.pruneOldSnapshots(sessionId);
      this.db.exec(`RELEASE "${sp}"`);
      this.remember(sessionId, head.id, digest);
      return {
        snapshot: {
          id: head.id,
          sessionId: head.session_id,
          turn: head.turn_index,
          createdAt: head.created_at,
          blocks: hydratedBlocks
        },
        created: true
      };
    } catch (error) {
      this.db.exec(`ROLLBACK TO "${sp}"`);
      this.db.exec(`RELEASE "${sp}"`);
      throw error;
    }
  }

  list(sessionId: string): ContextSnapshot[] {
    const rows = this.db
      .prepare(
        `SELECT id, session_id, turn_index, created_at, blocks_json
         FROM context_stack_snapshots
         WHERE session_id = ?
         ORDER BY turn_index ASC, created_at ASC, id ASC`
      )
      .all(sessionId) as unknown as SnapshotRow[];
    const resolveBlob = this.createBlobResolver();
    return orderContextSnapshots(rows.map((row) => toSnapshot(row, resolveBlob)));
  }

  pruneOrphanBlobs(): number {
    if (!this.hasBlobTables()) return 0;
    const res = this.db
      .prepare(
        `DELETE FROM context_snapshot_blobs
         WHERE NOT EXISTS (
           SELECT 1 FROM context_snapshot_blob_refs r
           WHERE r.digest = context_snapshot_blobs.digest
         )`
      )
      .run();
    return Number(res.changes ?? 0);
  }
}
