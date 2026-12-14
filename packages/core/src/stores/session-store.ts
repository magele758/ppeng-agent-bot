import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tryAcquireFdLock, type HeldFdLock } from '../teams/fd-lock.js';
import type { HistoryOptions, HistoryPage, HistoryContext } from '../session/history/types.js';
import { DatabaseSync } from 'node:sqlite';
import { captureTaskContext, taskContextTodos } from '../session/task-context.js';
import { createId, nowIso } from '../id.js';
import { serializeJson, parseJson, optionalString, boolToInt, intToBool } from './storage-helpers.js';
import { ValidationError } from '../errors.js';
import { normalizeReplyQuote, replyToFromColumn } from '../session/reply-quote.js';
import type { MessageReplyTo, MessageRole, SessionMessage, SessionRecord, SessionStatus } from '../types.js';
import {
  assertNoOpenToolWaveForCompact,
  assertReplaceRangeClosed,
  assertReplaceRangeCovered,
  assertSeqStrictlyIncreasing,
  foldSurface,
  parseSurfaceOp,
  type SurfaceNode,
  type SurfaceOp
} from '../session/surface-invariants.js';
import { assertWriterClaim, WriterClaimError } from '../session/writer-claim.js';
import type { SurfaceWriteOpts } from '../session/surface-store.js';
import {
  tokenizeHistoryQuery,
  type HistorySearchCandidate
} from '../session/history-retrieval.js';
import { clampSearchTextBatchSize, extractSearchableText, type SearchTextBackfillResult } from '../storage/searchable-text.js';

/** Per-message FTS delete. `message_id` is UNINDEXED, so equality on it scans the whole table. */
export const HISTORY_FTS_ROW_DELETE_SQL = 'DELETE FROM session_history_fts WHERE rowid = ?';

interface SearchTextBackfillRow {
  id: string;
  session_id: string;
  parts_json: string | null;
  surface_op: string | null;
}

export interface SessionMessageBodyHitRow {
  messageId: string;
  sessionId: string;
  role: string;
  partsJson: string;
  createdAt: string;
}

const SAVEPOINT_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface CreateSessionInput {
  title: string;
  mode: SessionRecord['mode'];
  agentId: string;
  taskId?: string;
  workspaceId?: string;
  parentSessionId?: string;
  background?: boolean;
  summary?: string;
  metadata?: Record<string, unknown>;
}

export interface AppendReplacementInput {
  startSeq: number;
  endSeq: number;
  role: MessageRole;
  parts: SessionMessage['parts'];
  key?: string;
  expectedWriterRunId?: string;
}

function historyRole(value: string | undefined): MessageRole | undefined {
  if (value === undefined || value === '') return undefined;
  switch (value) {
    case 'system':
    case 'user':
    case 'assistant':
    case 'tool':
      return value;
    default:
      throw new Error('Invalid history role');
  }
}

/**
 * Domain store for session + message persistence.
 * Shares the same DatabaseSync instance with SqliteStateStore.
 *
 * `session_messages` is an append-only WAL. Visibility is a surface algebra
 * (append / replace / hide). The model path must use {@link foldMessages},
 * never {@link listMessages}.
 */
export class SessionStore {
  private readonly writerBindings = new Map<string, string>();
  private historyFts: boolean | undefined;

  private readonly writerScope = new AsyncLocalStorage<{ sessionId: string; runId: string }>();
  private readonly messageSource = new AsyncLocalStorage<{ sessionId: string; sourceId: string; writerRunId?: string }>();
  private readonly writerLocks = new Map<string, { runId: string; held: HeldFdLock }>();
  constructor(private readonly db: DatabaseSync, private readonly dbPath?: string) {}

  getLocalWriterId(sessionId: string): string | undefined { return this.writerBindings.get(sessionId); }

  runWithWriter<T>(sessionId: string, runId: string, fn: () => Promise<T>): Promise<T> {
    return this.writerScope.run({ sessionId, runId }, fn);
  }

  /** Control-plane operations must validate current persisted state, not inherit a finished turn. */
  runWithoutWriterScope<T>(fn: () => T): T { return this.writerScope.exit(fn); }

  runWithMessageSource<T>(sessionId: string, sourceId: string, fn: () => Promise<T>): Promise<T> {
    return this.messageSource.run({ sessionId, sourceId }, fn);
  }

  runWithoutMessageSource<T>(fn: () => T): T { return this.messageSource.exit(fn); }

  messageIdsForSource(sessionId: string, sourceId: string): string[] {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_message_sources'").get()) return [];
    return this.db.prepare('SELECT message_id FROM session_message_sources WHERE session_id=? AND source_id=?').all(sessionId,sourceId).map(row=>String(row.message_id));
  }

  isWriterCurrent(sessionId: string, runId: string): boolean {
    return this.getSession(sessionId)?.activeWriterRunId === runId;
  }

  assertCurrentWriter(sessionId: string): void {
    const scope = this.writerScope.getStore();
    if (scope?.sessionId === sessionId && !this.isWriterCurrent(sessionId, scope.runId)) {
      throw new WriterClaimError(sessionId, scope.runId, this.getSession(sessionId)?.activeWriterRunId);
    }
  }

  transaction<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  savepoint<T>(name: string, fn: () => T): T {
    if (!SAVEPOINT_NAME_RE.test(name)) {
      throw new Error(`Invalid savepoint name: ${name}`);
    }
    this.db.exec(`SAVEPOINT ${name}`);
    try {
      const result = fn();
      this.db.exec(`RELEASE SAVEPOINT ${name}`);
      return result;
    } catch (error) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${name}`);
        this.db.exec(`RELEASE SAVEPOINT ${name}`);
      } catch {
        /* ignore rollback cleanup failure */
      }
      throw error;
    }
  }

  countActiveSessions(): number {
    const row = this.db
      .prepare(`SELECT count(*) AS n FROM sessions WHERE status IN ('running', 'queued')`)
      .get() as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  listRunningSessionIdsWithoutPendingApproval(): string[] {
    const rows = this.db
      .prepare(
        `SELECT id FROM sessions WHERE status = 'running' AND id NOT IN
         (SELECT session_id FROM approvals WHERE status = 'pending')`
      )
      .all() as Array<{ id: string }>;
    return rows.map((row) => String(row.id));
  }

  listCanonicalBotSessionIds(botIds: readonly string[]): string[] {
    if (botIds.length === 0) return [];
    const rows = this.db
      .prepare(
        `SELECT id FROM sessions
         WHERE json_extract(metadata_json, '$.canonicalBotChat') = 1
           AND json_extract(metadata_json, '$.botId') IN (SELECT value FROM json_each(?))
         ORDER BY updated_at DESC`
      )
      .all(JSON.stringify(botIds)) as Array<{ id: string }>;
    return rows.map((row) => String(row.id));
  }

  getVisibleAssistantTextSeq(sessionId: string, messageId: string): number | undefined {
    const row = this.db
      .prepare(
        `SELECT seq FROM session_messages
         WHERE id = ? AND session_id = ? AND role = 'assistant'
           AND (surface_op IS NULL OR surface_op != 'hide')
           AND EXISTS (
             SELECT 1 FROM json_each(parts_json) AS part
             WHERE json_extract(part.value, '$.type') = 'text'
               AND trim(json_extract(part.value, '$.text')) != ''
           )`
      )
      .get(messageId, sessionId) as { seq?: number } | undefined;
    return row ? Number(row.seq) : undefined;
  }

  listRoutineSummaryLinks(mainSessionId: string): Map<string, string> {
    if (
      !this.db
        .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_routine_summary_links'`)
        .get()
    ) {
      return new Map();
    }
    const rows = this.db
      .prepare(`SELECT message_id, run_id FROM bot_routine_summary_links WHERE main_session_id = ?`)
      .all(mainSessionId) as Array<{ message_id: string; run_id: string }>;
    return new Map(rows.map((row) => [String(row.message_id), String(row.run_id)]));
  }

  searchSessionMessageBodies(
    sessionIds: readonly string[],
    needleLower: string,
    limit: number
  ): SessionMessageBodyHitRow[] {
    if (!needleLower || sessionIds.length === 0 || limit < 1) return [];
    const rows = this.db
      .prepare(
        `SELECT id AS messageId,
                session_id AS sessionId,
                role,
                parts_json AS partsJson,
                created_at AS createdAt
         FROM session_messages
         WHERE session_id IN (SELECT value FROM json_each(?))
           AND (surface_op IS NULL OR surface_op != 'hide')
           AND EXISTS (
             SELECT 1
             FROM json_each(parts_json) AS part
             WHERE instr(lower(COALESCE(CAST(json_extract(part.value, '$.text') AS TEXT), '')), ?) > 0
                OR instr(lower(COALESCE(CAST(json_extract(part.value, '$.content') AS TEXT), '')), ?) > 0
           )
         ORDER BY created_at DESC, seq DESC, id DESC
         LIMIT ?`
      )
      .all(JSON.stringify(sessionIds), needleLower, needleLower, limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      messageId: String(row.messageId),
      sessionId: String(row.sessionId),
      role: String(row.role),
      partsJson: String(row.partsJson),
      createdAt: String(row.createdAt)
    }));
  }

  backfillSearchText(opts?: { batchSize?: number }): SearchTextBackfillResult {
    const batchSize = clampSearchTextBatchSize(opts?.batchSize);
    let scanned = 0;
    let updated = 0;
    this.transaction(() => {
      const rows = this.selectMissingSearchText(batchSize);
      scanned = rows.length;
      updated = this.writeSearchTextBatch(rows, this.historyFtsTablePresent());
    });
    return { scanned, updated, remaining: this.countMissingSearchText() };
  }

  private selectMissingSearchText(batchSize: number): SearchTextBackfillRow[] {
    return this.db.prepare(
      `SELECT id, session_id, parts_json, surface_op FROM session_messages WHERE search_text IS NULL ORDER BY rowid ASC LIMIT ?`
    ).all(batchSize) as unknown as SearchTextBackfillRow[];
  }

  private historyFtsTablePresent(): boolean {
    return Boolean(
      this.db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_history_fts'`).get()
    );
  }

  private countMissingSearchText(): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM session_messages WHERE search_text IS NULL`).get() as
      | { n?: number }
      | undefined;
    return Number(row?.n ?? 0);
  }

  private writeSearchTextBatch(rows: ReadonlyArray<SearchTextBackfillRow>, indexFts: boolean): number {
    if (indexFts) this.refreshHistoryFtsRowLookup();
    const update = this.db.prepare(
      `UPDATE session_messages SET search_text = ? WHERE id = ? AND search_text IS NULL AND parts_json IS ?`
    );
    let updated = 0;
    for (const row of rows) {
      const searchText = extractSearchableText(row.parts_json);
      const result = update.run(searchText, row.id, row.parts_json);
      if (Number(result.changes) !== 1) continue;
      if (indexFts && (row.surface_op == null || row.surface_op === 'append')) {
        this.syncHistoryIndex(row.id, row.session_id, searchText, true);
      }
      updated += 1;
    }
    return updated;
  }

  private writerPath(sessionId: string, runId: string): string | undefined {
    if (!this.dbPath || this.dbPath === ':memory:') return undefined;
    const key = createHash('sha256').update(sessionId + '\0' + runId).digest('hex');
    return join(dirname(this.dbPath), 'writer-locks', key + '.lock.db');
  }

  isSessionWriterLive(sessionId: string): boolean {
    const runId = this.getSession(sessionId)?.activeWriterRunId;
    if (!runId) return false;
    if (this.writerLocks.get(sessionId)?.runId === runId) return true;
    const path = this.writerPath(sessionId, runId);
    if (!path) return true;
    const probe = tryAcquireFdLock(path);
    if (!probe) return true;
    probe.release(); return false;
  }

  releaseWriterLocks(): void {
    for (const { held } of this.writerLocks.values()) held.release();
    this.writerLocks.clear();
  }

  sweepStaleWriterLocks(options?: { maxAgeMs?: number; nowMs?: number }): { removed: number; skippedActive: number } {
    const dbPath = this.dbPath;
    if (!dbPath || dbPath === ':memory:') return { removed: 0, skippedActive: 0 };
    const dir = join(dirname(dbPath), 'writer-locks');
    return sweepWriterLockDir(dir, this.activeWriterLockNames(), writerLockSweepLimits(options));
  }

  private activeWriterLockNames(): Set<string> {
    const names = new Set<string>();
    this.collectMemoryLockNames(names);
    this.collectPersistedLockNames(names);
    return names;
  }

  private collectMemoryLockNames(names: Set<string>): void {
    for (const [sessionId, lock] of this.writerLocks) this.rememberLockName(names, sessionId, lock.runId);
  }

  private collectPersistedLockNames(names: Set<string>): void {
    const rows = this.db.prepare(
      'SELECT id, active_writer_run_id FROM sessions WHERE active_writer_run_id IS NOT NULL'
    ).all() as Array<{ id: string; active_writer_run_id: string }>;
    for (const row of rows) this.rememberLockName(names, String(row.id), String(row.active_writer_run_id));
  }

  private rememberLockName(names: Set<string>, sessionId: string, runId: string): void {
    const path = this.writerPath(sessionId, runId);
    if (path) names.add(basename(path));
  }

  createSession(input: CreateSessionInput): SessionRecord {
    const now = nowIso();
    const session: SessionRecord = {
      id: createId('session'),
      title: input.title,
      mode: input.mode,
      status: 'idle',
      agentId: input.agentId,
      taskId: input.taskId,
      workspaceId: input.workspaceId,
      parentSessionId: input.parentSessionId,
      background: input.background ?? false,
      summary: input.summary,
      todo: [],
      metadata: input.metadata ?? {},
      createdAt: now,
      updatedAt: now
    };

    this.db
      .prepare(`
        INSERT INTO sessions (
          id, title, mode, status, agent_id, task_id, workspace_id, parent_session_id, background,
          summary, todo_json, metadata_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        session.id,
        session.title,
        session.mode,
        session.status,
        session.agentId,
        session.taskId ?? null,
        session.workspaceId ?? null,
        session.parentSessionId ?? null,
        boolToInt(session.background),
        session.summary ?? null,
        serializeJson(session.todo),
        serializeJson(session.metadata),
        session.createdAt,
        session.updatedAt
      );

    return session;
  }

  listSessions(): SessionRecord[] {
    const rows = this.db.prepare(`SELECT * FROM sessions ORDER BY updated_at DESC`).all() as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapSessionRow(row));
  }

  listIdleBackgroundSessions(modes: readonly string[]): SessionRecord[] {
    if (modes.length === 0) return [];
    const placeholders = modes.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT * FROM sessions WHERE background = 1 AND status = 'idle' AND mode IN (${placeholders}) ORDER BY updated_at DESC`
      )
      .all(...modes) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapSessionRow(row));
  }

  getSession(id: string): SessionRecord | undefined {
    const row = this.db.prepare(`SELECT * FROM sessions WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    return row ? this.mapSessionRow(row) : undefined;
  }

  updateSession(
    sessionId: string,
    patch: Partial<Omit<SessionRecord, 'id' | 'createdAt'>>
  ): SessionRecord {
    return this.transaction(() => {
    this.assertCurrentWriter(sessionId);
    const existing = this.getSession(sessionId);
    if (!existing) {
      throw new Error(`Session ${sessionId} not found`);
    }

    const next: SessionRecord = {
      ...existing,
      ...patch,
      updatedAt: nowIso()
    };

    this.db
      .prepare(`
        UPDATE sessions
        SET title = ?, mode = ?, status = ?, agent_id = ?, task_id = ?, workspace_id = ?,
            parent_session_id = ?, background = ?, summary = ?, todo_json = ?, metadata_json = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        next.title,
        next.mode,
        next.status,
        next.agentId,
        next.taskId ?? null,
        next.workspaceId ?? null,
        next.parentSessionId ?? null,
        boolToInt(next.background),
        next.summary ?? null,
        serializeJson(next.todo),
        serializeJson(next.metadata),
        next.updatedAt,
        next.id
      );

    return next;
    });
  }

  /**
   * Remove a session row and its session-scoped children. Optional FK tables
   * are skipped if they do not exist yet (older test DBs).
   */
  deleteSession(sessionId: string): boolean {
    if (!this.getSession(sessionId)) return false;
    const run = (sql: string, id: string) => {
      try {
        this.db.prepare(sql).run(id);
      } catch {
        /* table / column may be absent */
      }
    };
    this.db.exec('BEGIN');
    try {
      run("DELETE FROM daemon_control WHERE key = 'request-context:v1:' || ?", sessionId);
      run("DELETE FROM daemon_control WHERE key = 'request-wire:v1:' || ?", sessionId);
      for (const table of [
        'session_messages',
        'session_inbox',
        'session_memory',
        'approvals',
        'background_jobs',
        'image_assets',
        'scheduler_wake',
        'attachments',
        'artifacts',
        'goal_records',
        'agent_cases',
        'context_stack_snapshots'
      ]) {
        run(`DELETE FROM ${table} WHERE session_id = ?`, sessionId);
      }
      run('DELETE FROM mailbox WHERE session_id = ?', sessionId);
      run('UPDATE tasks SET session_id = NULL WHERE session_id = ?', sessionId);
      run('UPDATE self_heal_runs SET session_id = NULL WHERE session_id = ?', sessionId);
      run('UPDATE team_plans SET session_id = NULL WHERE session_id = ?', sessionId);
      this.db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return true;
  }

  claimWriter(sessionId: string, runId: string): void {
    const existing = this.getSession(sessionId);
    if (!existing) throw new Error(`Session ${sessionId} not found`);
    if (this.writerLocks.get(sessionId)?.runId === runId && existing.activeWriterRunId === runId) return;
    const path = this.writerPath(sessionId, runId);
    const held = path ? tryAcquireFdLock(path) : undefined;
    if (path && !held) throw new WriterClaimError(sessionId, runId, existing.activeWriterRunId);
    try {
      if (existing.activeWriterRunId && this.isSessionWriterLive(sessionId)) {
        throw new WriterClaimError(sessionId, runId, existing.activeWriterRunId);
      }
      const result = this.db.prepare(
        'UPDATE sessions SET active_writer_run_id = ?, updated_at = ? WHERE id = ? AND active_writer_run_id IS ?'
      ).run(runId, nowIso(), sessionId, existing.activeWriterRunId ?? null);
      if (!Number(result.changes)) throw new WriterClaimError(sessionId, runId, this.getSession(sessionId)?.activeWriterRunId);
      // A revoked older context may still be unwinding. Its handle is no longer authoritative.
      this.writerLocks.get(sessionId)?.held.release();
      if (held) this.writerLocks.set(sessionId, { runId, held });
      this.writerBindings.set(sessionId, runId);
    } catch (error) { held?.release(); throw error; }
  }

  releaseWriter(sessionId: string, runId: string): void {
    const existing = this.getSession(sessionId);
    if (existing?.activeWriterRunId === runId) {
      this.db.prepare('UPDATE sessions SET active_writer_run_id = NULL, updated_at = ? WHERE id = ? AND active_writer_run_id = ?')
        .run(nowIso(), sessionId, runId);
    }
    const lock = this.writerLocks.get(sessionId);
    if (lock?.runId === runId) { lock.held.release(); this.writerLocks.delete(sessionId); }
    if (this.writerBindings.get(sessionId) === runId) this.writerBindings.delete(sessionId);
  }

  /**
   * Drop selected parts from one append row. An empty remainder deletes the row.
   * The history index has an insert and a delete trigger but no update trigger,
   * so a rewrite deletes and reinserts the FTS row for the same message id.
   * Indexed text is the lean search_text, not the raw parts JSON.
   */
  rewriteMessageParts(sessionId: string, messageId: string, parts: SessionMessage['parts']): boolean {
    const row = this.db
      .prepare(`SELECT id FROM session_messages WHERE id = ? AND session_id = ? AND (surface_op IS NULL OR surface_op = 'append')`)
      .get(messageId, sessionId) as { id: string } | undefined;
    if (!row) return false;
    if (parts.length === 0) {
      this.db.prepare(`DELETE FROM session_messages WHERE id = ? AND session_id = ?`).run(messageId, sessionId);
    } else {
      const json = serializeJson(parts);
      const searchText = extractSearchableText(parts);
      this.db.prepare(`UPDATE session_messages SET parts_json = ?, search_text = ? WHERE id = ? AND session_id = ?`).run(json, searchText, messageId, sessionId);
      this.syncHistoryIndex(messageId, sessionId, searchText);
    }
    this.db.prepare(`UPDATE sessions SET updated_at = ? WHERE id = ?`).run(nowIso(), sessionId);
    return true;
  }

  /** One scan fills message_id → fts rowid. Later deletes use the rowid primary key. */
  private refreshHistoryFtsRowLookup(): void {
    this.db.exec(`
      CREATE TEMP TABLE IF NOT EXISTS session_history_fts_rowlookup (
        message_id TEXT NOT NULL,
        fts_rowid INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_session_history_fts_rowlookup_message
        ON session_history_fts_rowlookup(message_id);
      DELETE FROM session_history_fts_rowlookup;
      INSERT INTO session_history_fts_rowlookup(message_id, fts_rowid)
      SELECT message_id, rowid FROM session_history_fts;
    `);
  }

  private deleteHistoryFtsRows(messageId: string): void {
    const rowids = this.db
      .prepare(`SELECT fts_rowid FROM session_history_fts_rowlookup WHERE message_id = ?`)
      .all(messageId) as unknown as Array<{ fts_rowid: number | bigint }>;
    const remove = this.db.prepare(HISTORY_FTS_ROW_DELETE_SQL);
    for (const row of rowids) remove.run(row.fts_rowid);
    this.db.prepare(`DELETE FROM session_history_fts_rowlookup WHERE message_id = ?`).run(messageId);
  }

  /** Keep session_history_fts aligned with lean search text. Missing index is fine. */
  private syncHistoryIndex(messageId: string, sessionId: string, text: string, lookupReady = false): void {
    try {
      if (!lookupReady) this.refreshHistoryFtsRowLookup();
      this.deleteHistoryFtsRows(messageId);
      const inserted = this.db
        .prepare(`INSERT INTO session_history_fts(message_id, session_id, text) VALUES(?, ?, ?)`)
        .run(messageId, sessionId, text);
      this.db
        .prepare(`INSERT INTO session_history_fts_rowlookup(message_id, fts_rowid) VALUES(?, ?)`)
        .run(messageId, Number(inserted.lastInsertRowid));
    } catch (error) {
      const message = String(error);
      if (/no such (table|module)/i.test(message)) return;
      throw error;
    }
  }

  appendMessage(
    sessionId: string,
    role: MessageRole,
    parts: SessionMessage['parts'],
    opts?: SurfaceWriteOpts
  ): SessionMessage {
    return this.messageSource.getStore()?.sessionId === sessionId
      ? this.transaction(() => this.appendScopedMessage(sessionId,role,parts,opts))
      : this.appendScopedMessage(sessionId,role,parts,opts);
  }

  private appendScopedMessage(sessionId: string, role: MessageRole, parts: SessionMessage['parts'], opts?: SurfaceWriteOpts): SessionMessage {
    const replyTo = this.quoteForAppend(sessionId, role, opts?.replyTo);
    const node = this.insertSurfaceNode({
      sessionId,
      role,
      parts,
      surfaceOp: 'append',
      key: opts?.key,
      expectedWriterRunId: opts?.expectedWriterRunId,
      replyTo
    });
    const message = this.surfaceToMessage(node);
    const source = this.messageSource.getStore();
    const writer = this.writerScope.getStore();
    if (source?.sessionId === sessionId && writer?.sessionId === sessionId && !source.writerRunId) source.writerRunId = writer.runId;
    const sameWriter = !source?.writerRunId || source.writerRunId === writer?.runId;
    if (source?.sessionId === sessionId && sameWriter && (role === 'assistant' || role === 'tool')) {
      this.db.prepare('INSERT INTO session_message_sources VALUES(?,?,?)').run(message.id,sessionId,source.sourceId);
    }
    const session = this.getSession(sessionId);
    if (session) {
      const metadata = captureTaskContext(session, message);
      if (metadata) this.updateSession(sessionId, { metadata, todo: taskContextTodos(metadata) });
    }
    return message;
  }

  appendReplacement(sessionId: string, input: AppendReplacementInput): SessionMessage {
    const wal = this.listSurfaceNodes(sessionId);
    assertSeqStrictlyIncreasing(wal);
    assertReplaceRangeCovered(wal, input.startSeq, input.endSeq);
    assertReplaceRangeClosed(wal, input.startSeq, input.endSeq);
    const node = this.insertSurfaceNode({
      sessionId,
      role: input.role,
      parts: input.parts,
      surfaceOp: 'replace',
      key: input.key,
      replacesStart: input.startSeq,
      replacesEnd: input.endSeq,
      expectedWriterRunId: input.expectedWriterRunId
    });
    return this.surfaceToMessage(node);
  }

  hideByKey(sessionId: string, key: string, opts?: { expectedWriterRunId?: string }): number {
    if (!key) return 0;
    const folded = this.foldMessages(sessionId);
    const targets = folded.filter((m) => m.key === key && m.seq !== undefined);
    for (const message of targets) {
      this.insertSurfaceNode({
        sessionId,
        role: message.role,
        parts: [],
        surfaceOp: 'hide',
        key,
        replacesStart: message.seq,
        replacesEnd: message.seq,
        expectedWriterRunId: opts?.expectedWriterRunId
      });
    }
    return targets.length;
  }

  hideRange(
    sessionId: string,
    startSeq: number,
    endSeq: number,
    opts?: { expectedWriterRunId?: string }
  ): SessionMessage {
    const wal = this.listSurfaceNodes(sessionId);
    assertSeqStrictlyIncreasing(wal);
    assertReplaceRangeCovered(wal, startSeq, endSeq);
    const node = this.insertSurfaceNode({
      sessionId,
      role: 'system',
      parts: [],
      surfaceOp: 'hide',
      replacesStart: startSeq,
      replacesEnd: endSeq,
      expectedWriterRunId: opts?.expectedWriterRunId
    });
    return this.surfaceToMessage(node);
  }

  /**
   * Unique packing entry for the model path. Hide/replace ops shadow earlier
   * seqs; hide rows themselves never appear.
   */
  foldMessages(sessionId: string): SessionMessage[] {
    // A read savepoint gives metadata and payload queries one snapshot, including
    // when called inside a writer's existing transaction. No cross-call cache.
    const savepoint = createId('fold');
    this.db.exec(`SAVEPOINT "${savepoint}"`);
    try {
      const rows = this.db.prepare(`SELECT id, session_id, seq, surface_op, replaces_start, replaces_end, key
        FROM session_messages WHERE session_id = ? ORDER BY seq ASC, created_at ASC, id ASC`).all(sessionId) as Array<Record<string, unknown>>;
      // Reuse original coercion and invariant validation without reading raw text.
      const metadata = rows.map(row => this.mapSurfaceRow({...row, parts_json: '[]', role: 'system', created_at: ''}));
      assertSeqStrictlyIncreasing(metadata);
      if (rows.some(row => typeof row.seq !== 'number' || !Number.isSafeInteger(row.seq))) return foldSurface(this.listSurfaceNodes(sessionId));
      const intervals = this.foldShadowIntervals(metadata);
      if (!intervals) return foldSurface(this.listSurfaceNodes(sessionId));
      return this.readVisibleFoldRows(sessionId, intervals).map(row => this.surfaceToMessage(this.mapSurfaceRow(row)));
    } finally {
      this.db.exec(`RELEASE "${savepoint}"`);
    }
  }

  private foldShadowIntervals(nodes: SurfaceNode[]): Array<[number, number]> | undefined {
    const ranges: Array<[number, number]> = [];
    const latestSummary = nodes.filter(node => node.surfaceOp === 'replace' && node.key === 'compact-summary').at(-1)?.seq;
    for (const node of nodes) {
      if (node.surfaceOp === 'replace' && node.key === 'compact-summary' && node.seq !== latestSummary) ranges.push([node.seq, node.seq]);
      if (node.surfaceOp !== 'replace' && node.surfaceOp !== 'hide') continue;
      const start = node.replacesStart, end = node.replacesEnd;
      if (!Number.isInteger(start) || !Number.isInteger(end)) continue;
      // Preserve legacy Set-based behavior for unusual values outside safe integers.
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return undefined;
      if (start! <= end!) ranges.push([start!, end!]);
    }
    ranges.sort((a, b) => a[0] - b[0]);
    const merged: Array<[number, number]> = [];
    for (const [start, end] of ranges) {
      const previous = merged[merged.length - 1];
      if (previous && start <= previous[1] + 1) previous[1] = Math.max(previous[1], end);
      else merged.push([start, end]);
    }
    return merged;
  }

  private readVisibleFoldRows(sessionId: string, intervals: Array<[number, number]>): Array<Record<string, unknown>> {
    const rows: Array<Record<string, unknown>> = [];
    let lower: number | undefined;
    for (const [upper, end] of intervals) {
      for (const row of this.readFoldInterval(sessionId, lower, upper)) rows.push(row);
      lower = end;
    }
    for (const row of this.readFoldInterval(sessionId, lower)) rows.push(row);
    return rows;
  }

  private readFoldInterval(sessionId: string, lower?: number, upper?: number): Array<Record<string, unknown>> {
    const where = ["session_id = ?", "(surface_op IS NULL OR surface_op != 'hide')"];
    const args: Array<string | number> = [sessionId];
    if (lower !== undefined) { where.push('seq > ?'); args.push(lower); }
    if (upper !== undefined) { where.push('seq < ?'); args.push(upper); }
    return this.db.prepare(`SELECT * FROM session_messages WHERE ${where.join(' AND ')} ORDER BY seq ASC, created_at ASC, id ASC`).all(...args) as Array<Record<string, unknown>>;
  }

  /**
   * Full WAL for audit / UI (append + replace rows). Hide ops are not content.
   * The model path must not use this as input.
   */
  hasAssistantOrToolMessage(sessionId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS hit FROM session_messages
         WHERE session_id = ?
           AND role IN ('assistant', 'tool')
           AND (surface_op IS NULL OR surface_op != 'hide')
         LIMIT 1`
      )
      .get(sessionId);
    return Boolean(row);
  }

  listMessages(sessionId: string): SessionMessage[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM session_messages
         WHERE session_id = ?
           AND (surface_op IS NULL OR surface_op != 'hide')
         ORDER BY seq ASC, created_at ASC, id ASC`
      )
      .all(sessionId) as Array<Record<string, unknown>>;

    return rows.map((row) => this.surfaceToMessage(this.mapSurfaceRow(row)));
  }

  /**
   * One page of {@link listMessages} (the Lab transcript), newest first when
   * `beforeSeq` is omitted. `beforeSeq` is exclusive, so the next page starts
   * on the message immediately before this page. Callers that need the whole
   * transcript keep using {@link listMessages}.
   */
  listVisibleMessagesPage(sessionId: string, opts: { limit?: number; beforeSeq?: number } = {}): HistoryPage {
    const limit = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 40)));
    if (!Number.isFinite(limit)) throw new Error('Invalid history limit');
    const where = ['session_id = ?', "(surface_op IS NULL OR surface_op != 'hide')"];
    const args: Array<string | number> = [sessionId];
    if (opts.beforeSeq !== undefined) {
      if (!Number.isSafeInteger(opts.beforeSeq) || opts.beforeSeq < 1) throw new Error('Invalid history cursor');
      where.push('seq < ?');
      args.push(opts.beforeSeq);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM session_messages
         WHERE ${where.join(' AND ')}
         ORDER BY seq DESC, created_at DESC, id DESC
         LIMIT ?`
      )
      .all(...args, limit + 1) as Array<Record<string, unknown>>;
    const hasMore = rows.length > limit;
    const messages = rows
      .slice(0, limit)
      .reverse()
      .map((row) => this.surfaceToMessage(this.mapSurfaceRow(row)));
    return { messages, hasMore, nextCursor: hasMore ? messages[0]?.seq ?? null : null };
  }

  /** Raw append history: replacements never destroy the source rows. Bound by an indexed sequence cursor. */
  listHistory(sessionId: string, opts: HistoryOptions = {}): HistoryPage {
    const limit = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 50)));
    if (!Number.isFinite(limit)) throw new Error('Invalid history limit');
    let source = 'session_messages';
    const where = ["session_messages.session_id = ?", "(surface_op IS NULL OR surface_op = 'append')"];
    const args: (string | number)[] = [sessionId];
    if (opts.beforeSeq !== undefined) {
      if (!Number.isSafeInteger(opts.beforeSeq) || opts.beforeSeq < 1) throw new Error('Invalid history cursor');
      where.push('session_messages.seq < ?'); args.push(opts.beforeSeq);
    }
    const role = historyRole(opts.role);
    if (role) {
      where.push('session_messages.role = ?');
      args.push(role);
    }
    for (const [value, operator] of [[opts.from, '>='], [opts.to, '<=']] as const) {
      if (value !== undefined) {
        const stamp = new Date(value);
        if (!Number.isFinite(stamp.getTime())) throw new Error('Invalid history time');
        where.push(`session_messages.created_at ${operator} ?`); args.push(stamp.toISOString());
      }
    }
    if (opts.query?.trim()) {
      where.push("EXISTS (SELECT 1 FROM json_each(parts_json) AS part WHERE (json_extract(part.value, '$.text') LIKE ? ESCAPE '\\' OR json_extract(part.value, '$.content') LIKE ? ESCAPE '\\'))");
      const pattern = '%' + opts.query.trim().replace(/[\\%_]/g, '\\$&') + '%'; args.push(pattern, pattern);
      if (this.historyFts === undefined) {
        try { this.db.prepare('SELECT 1 FROM session_history_fts LIMIT 0').all(); this.historyFts = true; } catch { this.historyFts = false; }
      }
      // The FTS corpus stores JSON, so only characters preserved verbatim in JSON
      // are eligible for literal MATCH. Exact extracted-part matching stays authoritative.
      const query = opts.query.trim();
      const literalCandidate = query.length >= 3 && /^[\x20-\x7e]+$/.test(query) && !/["\\]/.test(query);
      if (this.historyFts && literalCandidate) {
        // DISTINCT protects stable pages even if a legacy FTS table has duplicate rows.
        // CROSS JOIN starts from selective trigram candidates, then looks up message ids.
        source = '(SELECT DISTINCT message_id FROM session_history_fts WHERE session_history_fts MATCH ?) AS candidate CROSS JOIN session_messages ON session_messages.id = candidate.message_id';
        args.unshift('"' + query + '"');
      } else if (this.historyFts && query.length >= 3 && !/[\\%_"\x00-\x1f]/.test(opts.query)) {
        where.push('id IN (SELECT message_id FROM session_history_fts WHERE text LIKE ?)'); args.push(pattern);
      }

    }
    const rows = this.db.prepare(`SELECT session_messages.* FROM ${source} WHERE ${where.join(' AND ')} ORDER BY session_messages.seq DESC LIMIT ?`).all(...args, limit + 1) as Array<Record<string, unknown>>;
    const hasMore = rows.length > limit;
    const messages = rows.slice(0, limit).reverse().map(row => this.surfaceToMessage(this.mapSurfaceRow(row)));
    return { messages, hasMore, nextCursor: hasMore ? messages[0]?.seq ?? null : null };
  }

  readHistory(sessionId: string, seq: number, before = 5, after = 5): HistoryContext | undefined {
    if (!Number.isSafeInteger(seq) || seq < 1) throw new Error('Invalid history sequence');
    const raw = "(surface_op IS NULL OR surface_op = 'append')";
    const row = this.db.prepare(`SELECT * FROM session_messages WHERE session_id = ? AND seq = ? AND ${raw}`).get(sessionId, seq) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const bound = (n: number) => Number.isFinite(n) ? Math.min(50, Math.max(0, Math.floor(n))) : 5;
    const older = this.db.prepare(`SELECT * FROM session_messages WHERE session_id = ? AND seq < ? AND ${raw} ORDER BY seq DESC LIMIT ?`).all(sessionId, seq, bound(before)) as Array<Record<string, unknown>>;
    const newer = this.db.prepare(`SELECT * FROM session_messages WHERE session_id = ? AND seq > ? AND ${raw} ORDER BY seq ASC LIMIT ?`).all(sessionId, seq, bound(after)) as Array<Record<string, unknown>>;
    const map = (r: Record<string, unknown>) => this.surfaceToMessage(this.mapSurfaceRow(r));
    return { message: map(row), messages: [...older.reverse(), row, ...newer].map(map) };
  }

  /** Resolve an original source ref with one indexed id lookup, never hydrate the whole WAL. */
  readHistoryById(sessionId: string, messageId: string): SessionMessage | undefined {
    const row = this.db.prepare("SELECT * FROM session_messages WHERE id = ? AND session_id = ? AND (surface_op IS NULL OR surface_op = 'append')").get(messageId, sessionId) as Record<string, unknown> | undefined;
    return row ? this.surfaceToMessage(this.mapSurfaceRow(row)) : undefined;
  }

  /**
   * Indexed cross-session transcript search over authorized `sessionIds` only.
   * Uses `session_history_fts` trigram index for exact phrases and multi-term
   * queries when available, with safe parameterized LIKE fallback when FTS is
   * absent or tokens are shorter than 3 codepoints.
   */
  searchHistoryMessages(opts: {
    sessionIds: string[];
    query: string;
    limit: number;
  }): HistorySearchCandidate[] {
    const sessionIds = uniqueNonEmptyStrings(opts.sessionIds);
    const query = typeof opts.query === 'string' ? opts.query.trim() : '';
    const limit = clampHistoryCandidateLimit(opts.limit);
    if (sessionIds.length === 0 || !query || limit < 1) return [];

    const sessionIdsJson = JSON.stringify(sessionIds);
    const hasFts = this.historyFtsTablePresent();
    const seen = new Set<string>();
    const candidates: HistorySearchCandidate[] = [];
    const appendRows = (rows: Array<Record<string, unknown>>) => {
      for (const row of rows) {
        const node = this.mapSurfaceRow(row);
        if (seen.has(node.id)) continue;
        seen.add(node.id);
        candidates.push({ sessionId: node.sessionId, message: node });
        if (candidates.length >= limit) break;
      }
    };

    appendRows(this.queryHistoryExact(sessionIdsJson, query, limit, hasFts));
    if (candidates.length >= limit) return candidates;

    const tokens = tokenizeHistoryQuery(query);
    if (tokens.length <= 1) return candidates;

    const phaseLimit = Math.min(500, limit + seen.size);
    appendRows(this.queryHistoryAllTokens(sessionIdsJson, tokens, phaseLimit, hasFts));
    if (candidates.length >= limit) return candidates;

    const orLimit = Math.min(500, limit + seen.size);
    appendRows(this.queryHistoryAnyToken(sessionIdsJson, tokens, orLimit, hasFts));
    return candidates;
  }

  private queryHistoryExact(
    sessionIdsJson: string,
    query: string,
    limit: number,
    hasFts: boolean
  ): Array<Record<string, unknown>> {
    if (hasFts && canUseFtsTrigramTerm(query)) {
      const ftsRows = this.runHistoryFtsQuery(quoteFtsLiteral(query), sessionIdsJson, [], limit, false);
      if (ftsRows !== null) return ftsRows;
    }
    return this.runHistoryLikeQuery(sessionIdsJson, [query], 'AND', limit);
  }

  private queryHistoryAllTokens(
    sessionIdsJson: string,
    tokens: readonly string[],
    limit: number,
    hasFts: boolean
  ): Array<Record<string, unknown>> {
    const ftsTokens = hasFts ? tokens.filter(canUseFtsTrigramTerm) : [];
    if (ftsTokens.length > 0) {
      const shortTokens = tokens.filter((token) => !canUseFtsTrigramTerm(token));
      const matchExpr = ftsTokens.map(quoteFtsLiteral).join(' ');
      const ftsRows = this.runHistoryFtsQuery(matchExpr, sessionIdsJson, shortTokens, limit, false);
      if (ftsRows !== null) return ftsRows;
    }
    return this.runHistoryLikeQuery(sessionIdsJson, tokens, 'AND', limit);
  }

  private queryHistoryAnyToken(
    sessionIdsJson: string,
    tokens: readonly string[],
    limit: number,
    hasFts: boolean
  ): Array<Record<string, unknown>> {
    const ftsTokens = hasFts ? tokens.filter(canUseFtsTrigramTerm) : [];
    const shortTokens = hasFts ? tokens.filter((token) => !canUseFtsTrigramTerm(token)) : [...tokens];
    const rows: Array<Record<string, unknown>> = [];
    if (ftsTokens.length > 0) {
      const matchExpr = ftsTokens.map(quoteFtsLiteral).join(' OR ');
      const ftsRows = this.runHistoryFtsQuery(matchExpr, sessionIdsJson, [], limit, true);
      if (ftsRows === null) return this.runHistoryLikeQuery(sessionIdsJson, tokens, 'OR', limit);
      rows.push(...ftsRows);
    }
    if (shortTokens.length > 0 && rows.length < limit) {
      rows.push(...this.runHistoryLikeQuery(sessionIdsJson, shortTokens, 'OR', limit));
    }
    return rows;
  }

  private runHistoryFtsQuery(
    matchExpr: string,
    sessionIdsJson: string,
    extraLikeTokens: readonly string[],
    limit: number,
    rankByRelevance: boolean
  ): Array<Record<string, unknown>> | null {
    const extraWhere: string[] = [];
    const args: Array<string | number> = [matchExpr, sessionIdsJson, sessionIdsJson];
    for (const token of extraLikeTokens) {
      extraWhere.push(HISTORY_LIKE_TERM_SQL);
      const pattern = escapeLikePattern(token);
      args.push(pattern, pattern, pattern);
    }
    const extraClause = extraWhere.length > 0 ? ` AND ${extraWhere.join(' AND ')}` : '';
    const baseSql = rankByRelevance ? HISTORY_FTS_RANKED_SQL : HISTORY_FTS_RECENCY_SQL;
    const orderSql = rankByRelevance ? HISTORY_RANKED_ORDER_LIMIT : HISTORY_RECENCY_ORDER_LIMIT;
    try {
      return this.db.prepare(`${baseSql}${extraClause} ${orderSql}`).all(...args, limit) as Array<Record<string, unknown>>;
    } catch {
      return null;
    }
  }

  private runHistoryLikeQuery(
    sessionIdsJson: string,
    tokens: readonly string[],
    combinator: 'AND' | 'OR',
    limit: number
  ): Array<Record<string, unknown>> {
    if (tokens.length === 0) return [];
    const clauses: string[] = [];
    const args: Array<string | number> = [sessionIdsJson];
    for (const token of tokens) {
      clauses.push(HISTORY_LIKE_TERM_SQL);
      const pattern = escapeLikePattern(token);
      args.push(pattern, pattern, pattern);
    }
    const sql = `SELECT session_messages.* FROM session_messages WHERE ${HISTORY_APPEND_WHERE} AND (${clauses.join(` ${combinator} `)}) ${HISTORY_RECENCY_ORDER_LIMIT}`;
    return this.db.prepare(sql).all(...args, limit) as Array<Record<string, unknown>>;
  }

  listSurfaceNodes(sessionId: string): SurfaceNode[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM session_messages WHERE session_id = ? ORDER BY seq ASC, created_at ASC, id ASC`
      )
      .all(sessionId) as Array<Record<string, unknown>>;
    const nodes = rows.map((row) => this.mapSurfaceRow(row));
    assertSeqStrictlyIncreasing(nodes);
    return nodes;
  }

  /** Compact helpers: throw if fold currently has an unmatched tool_call. */
  assertFoldClosedForCompact(sessionId: string): void {
    assertNoOpenToolWaveForCompact(this.foldMessages(sessionId));
  }

  copyWalPrefix(fromId: string, toId: string, endSeq: number): number {
    const nodes = this.listSurfaceNodes(fromId).filter((n) => n.seq <= endSeq);
    const copiedIds = new Map(nodes.map(node => [node.id, createId('msg')]));
    const insert = this.db.prepare(`
      INSERT INTO session_messages (
        id, session_id, role, parts_json, created_at,
        seq, key, surface_op, replaces_start, replaces_end, reply_to_json, search_text
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const node of nodes) {
      insert.run(
        copiedIds.get(node.id)!,
        toId,
        node.role,
        serializeJson(node.parts),
        node.createdAt,
        node.seq,
        node.key ?? null,
        node.surfaceOp,
        node.replacesStart ?? null,
        node.replacesEnd ?? null,
        node.replyTo ? serializeJson({ ...node.replyTo, messageId: copiedIds.get(node.replyTo.messageId) ?? node.replyTo.messageId }) : null,
        extractSearchableText(node.parts)
      );
    }
    if (nodes.length > 0) {
      this.db.prepare(`UPDATE sessions SET updated_at = ? WHERE id = ?`).run(nowIso(), toId);
    }
    return nodes.length;
  }

  private nextSeq(sessionId: string): number {
    const row = this.db
      .prepare(`SELECT MAX(seq) AS m FROM session_messages WHERE session_id = ?`)
      .get(sessionId) as { m: number | null } | undefined;
    return (row?.m ?? 0) + 1;
  }

  quoteForAppend(sessionId: string, role: MessageRole, raw: unknown): MessageReplyTo | undefined {
    if (raw == null) return undefined;
    if (role !== 'user') throw new ValidationError('replyTo is only valid on a user message');
    const quote = normalizeReplyQuote(raw);
    const row = this.db
      .prepare(
        `SELECT role FROM session_messages
         WHERE id = ? AND session_id = ? AND (surface_op IS NULL OR surface_op != 'hide')`
      )
      .get(quote.messageId, sessionId) as { role: string } | undefined;
    if (!row) throw new ValidationError('replyTo message not found');
    if (row.role !== 'assistant') throw new ValidationError('replyTo must quote a bot reply');
    return quote;
  }

  private insertSurfaceNode(input: {
    sessionId: string;
    role: MessageRole;
    parts: SessionMessage['parts'];
    surfaceOp: SurfaceOp;
    key?: string;
    replacesStart?: number;
    replacesEnd?: number;
    expectedWriterRunId?: string;
    replyTo?: MessageReplyTo;
  }): SurfaceNode {
    return this.transaction(() => {
    this.assertCurrentWriter(input.sessionId);
    const session = this.getSession(input.sessionId);
    if (input.expectedWriterRunId !== undefined && input.expectedWriterRunId !== session?.activeWriterRunId) {
      throw new WriterClaimError(input.sessionId, input.expectedWriterRunId, session?.activeWriterRunId);
    }
    assertWriterClaim({
      sessionId: input.sessionId,
      activeWriterRunId: session?.activeWriterRunId,
      expectedWriterRunId: input.expectedWriterRunId,
      boundWriterRunId: this.writerBindings.get(input.sessionId)
    });
    const now = nowIso();
    const node: SurfaceNode = {
      id: createId('msg'),
      sessionId: input.sessionId,
      seq: this.nextSeq(input.sessionId),
      key: input.key,
      surfaceOp: input.surfaceOp,
      replacesStart: input.replacesStart,
      replacesEnd: input.replacesEnd,
      role: input.role,
      parts: input.parts,
      createdAt: now,
      ...(input.replyTo ? { replyTo: input.replyTo } : {})
    };

    const searchText = extractSearchableText(node.parts);
    this.db
      .prepare(`
        INSERT INTO session_messages (
          id, session_id, role, parts_json, created_at,
          seq, key, surface_op, replaces_start, replaces_end, reply_to_json, search_text
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        node.id,
        node.sessionId,
        node.role,
        serializeJson(node.parts),
        node.createdAt,
        node.seq,
        node.key ?? null,
        node.surfaceOp,
        node.replacesStart ?? null,
        node.replacesEnd ?? null,
        node.replyTo ? serializeJson(node.replyTo) : null,
        searchText
      );

    this.db.prepare(`UPDATE sessions SET updated_at = ? WHERE id = ?`).run(node.createdAt, input.sessionId);
    return node;
    });
  }

  private mapSurfaceRow(row: Record<string, unknown>): SurfaceNode {
    const seqRaw = row.seq;
    const seq = typeof seqRaw === 'number' ? seqRaw : Number(seqRaw);
    const key = optionalString(row.key);
    const replacesStart =
      row.replaces_start == null ? undefined : Number(row.replaces_start);
    const replacesEnd = row.replaces_end == null ? undefined : Number(row.replaces_end);
    const replyTo = replyToFromColumn(row.reply_to_json);
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      seq,
      key,
      surfaceOp: parseSurfaceOp(row.surface_op),
      replacesStart: Number.isFinite(replacesStart as number) ? replacesStart : undefined,
      replacesEnd: Number.isFinite(replacesEnd as number) ? replacesEnd : undefined,
      role: String(row.role) as MessageRole,
      parts: parseJson<SessionMessage['parts']>(String(row.parts_json)) ?? [],
      createdAt: String(row.created_at),
      ...(replyTo ? { replyTo } : {})
    };
  }

  private surfaceToMessage(node: SurfaceNode): SessionMessage {
    return {
      id: node.id,
      sessionId: node.sessionId,
      role: node.role,
      parts: node.parts,
      createdAt: node.createdAt,
      seq: node.seq,
      ...(node.key ? { key: node.key } : {}),
      ...(node.replyTo ? { replyTo: node.replyTo } : {})
    };
  }

  private mapSessionRow(row: Record<string, unknown>): SessionRecord {
    return {
      id: String(row.id),
      title: String(row.title),
      mode: String(row.mode) as SessionRecord['mode'],
      status: String(row.status) as SessionStatus,
      agentId: String(row.agent_id),
      taskId: optionalString(row.task_id),
      workspaceId: optionalString(row.workspace_id),
      parentSessionId: optionalString(row.parent_session_id),
      background: intToBool(row.background),
      summary: optionalString(row.summary),
      todo: parseJson<SessionRecord['todo']>(String(row.todo_json)) ?? [],
      metadata: parseJson<Record<string, unknown>>(String(row.metadata_json)) ?? {},
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      activeWriterRunId: optionalString(row.active_writer_run_id)
    };
  }
}

const DEFAULT_WRITER_LOCK_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const HISTORY_APPEND_WHERE =
  `session_messages.session_id IN (SELECT value FROM json_each(?)) AND (session_messages.surface_op IS NULL OR session_messages.surface_op = 'append')`;

const HISTORY_FTS_RECENCY_SQL = `
  SELECT session_messages.*
  FROM (
    SELECT DISTINCT message_id
    FROM session_history_fts
    WHERE session_history_fts MATCH ?
      AND session_id IN (SELECT value FROM json_each(?))
  ) AS candidate
  CROSS JOIN session_messages ON session_messages.id = candidate.message_id
  WHERE ${HISTORY_APPEND_WHERE}
`;

const HISTORY_FTS_RANKED_SQL = `
  SELECT session_messages.*
  FROM (
    SELECT message_id, MIN(rank) AS best_rank
    FROM session_history_fts
    WHERE session_history_fts MATCH ?
      AND session_id IN (SELECT value FROM json_each(?))
    GROUP BY message_id
  ) AS candidate
  CROSS JOIN session_messages ON session_messages.id = candidate.message_id
  WHERE ${HISTORY_APPEND_WHERE}
`;

const HISTORY_RECENCY_ORDER_LIMIT =
  `ORDER BY session_messages.created_at DESC, session_messages.seq DESC, session_messages.id DESC LIMIT ?`;

const HISTORY_RANKED_ORDER_LIMIT =
  `ORDER BY candidate.best_rank ASC, session_messages.created_at DESC, session_messages.seq DESC, session_messages.id DESC LIMIT ?`;

const HISTORY_LIKE_TERM_SQL = `(
  (session_messages.search_text IS NOT NULL AND session_messages.search_text LIKE ? ESCAPE '\\')
  OR (
    session_messages.search_text IS NULL
    AND EXISTS (
      SELECT 1 FROM json_each(session_messages.parts_json) AS part
      WHERE json_extract(part.value, '$.text') LIKE ? ESCAPE '\\'
         OR json_extract(part.value, '$.content') LIKE ? ESCAPE '\\'
    )
  )
)`;

function uniqueNonEmptyStrings(values: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string' || value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function clampHistoryCandidateLimit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const n = Math.floor(value);
  if (n < 1) return 0;
  return Math.min(500, n);
}

function ftsCodePointLength(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

function canUseFtsTrigramTerm(term: string): boolean {
  return ftsCodePointLength(term) >= 3 && !term.includes('\0');
}

function quoteFtsLiteral(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

function escapeLikePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, '\\$&')}%`;
}

function writerLockSweepLimits(options?: { maxAgeMs?: number; nowMs?: number }): { maxAgeMs: number; nowMs: number } {
  return {
    maxAgeMs: options?.maxAgeMs ?? DEFAULT_WRITER_LOCK_MAX_AGE_MS,
    nowMs: options?.nowMs ?? Date.now(),
  };
}

function sweepWriterLockDir(
  dir: string,
  active: Set<string>,
  limits: { maxAgeMs: number; nowMs: number }
): { removed: number; skippedActive: number } {
  if (!existsSync(dir)) return { removed: 0, skippedActive: 0 };
  const totals = { removed: 0, skippedActive: 0 };
  for (const name of writerLockFileNames(dir)) noteLockOutcome(totals, judgeWriterLock(join(dir, name), name, active, limits));
  return totals;
}

function noteLockOutcome(totals: { removed: number; skippedActive: number }, outcome: 'active' | 'removed' | 'skip'): void {
  if (outcome === 'active') totals.skippedActive += 1;
  else if (outcome === 'removed') totals.removed += 1;
}

function writerLockFileNames(dir: string): string[] {
  try {
    return readdirSync(dir).filter(isWriterLockName);
  } catch {
    return [];
  }
}

function isWriterLockName(name: string): boolean {
  return name.endsWith('.lock.db');
}

function judgeWriterLock(
  fullPath: string,
  name: string,
  active: Set<string>,
  limits: { maxAgeMs: number; nowMs: number }
): 'active' | 'removed' | 'skip' {
  if (active.has(name)) return 'active';
  if (lockStillFresh(fullPath, limits)) return 'skip';
  return releaseStaleLock(fullPath);
}

function lockStillFresh(fullPath: string, limits: { maxAgeMs: number; nowMs: number }): boolean {
  const mtimeMs = fileMtimeMs(fullPath);
  if (mtimeMs === undefined) return true;
  return limits.nowMs - mtimeMs < limits.maxAgeMs;
}

function fileMtimeMs(fullPath: string): number | undefined {
  try {
    return statSync(fullPath).mtimeMs;
  } catch {
    return undefined;
  }
}

function releaseStaleLock(fullPath: string): 'active' | 'removed' {
  const probe = tryAcquireFdLock(fullPath);
  if (!probe) return 'active';
  probe.release();
  unlinkLockFile(fullPath);
  return 'removed';
}

function unlinkLockFile(fullPath: string): void {
  try {
    unlinkSync(fullPath);
  } catch (err) {
    if (lockErrno(err) !== 'ENOENT') throw err;
  }
}

function lockErrno(err: unknown): string | undefined {
  if (!isLockErrno(err)) return undefined;
  return typeof err.code === 'string' ? err.code : undefined;
}

function isLockErrno(err: unknown): err is { code?: unknown } {
  return Boolean(err) && typeof err === 'object';
}
