import { sharedMessageVisible } from './bots/shared-context-isolation.js';
import {SourceLedger} from './learning/sources.js';
/**
 * Persistent state for single-node / dev: SQLite + same-process stores.
 * Multi-replica cloud routing: use `storage/provider-config.ts` + `repository-factory.ts` (PG event buffer,
 * tiered assets, PG skill catalog); core session/task rows remain here until SqliteStateStore → PG migration.
 */
import { mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
// IMPORTANT: side-effect import — must run before `node:sqlite` is loaded so
// the experimental warning listener is in place when DatabaseSync emits it.
import './silence-sqlite-warning.js';
import { DatabaseSync } from 'node:sqlite';
import { applyMigrations, ensureAuxSchemas, getCurrentSchemaVersion, LATEST_SCHEMA_VERSION } from './stores/migrations/index.js';
import { readApprovalWake, unattendedApprovalDeadline } from './approval/unattended-approval.js';
import { SessionMemoryBridge } from './memory/session-memory-bridge.js';
import type { AgentMemoryStore } from './memory/store.js';
import { OrchestratorStore } from './orchestrator/store.js';
import { SwarmStore } from './swarm/store.js';
import { GoalStore } from './goal/goal-store.js';
import { ProjectStore } from './workspace/project-store.js';
import { CloudFolderStore } from './workspace/cloud-store.js';
import { TeamPlanStore } from './teams/store.js';
import { CapabilityStore } from './discovery/store.js';
import { SidechatStore } from './sidechat/store.js';
import { AuthStore } from './auth/store.js';
import { ResourceOwnerStore } from './auth/resource-owners.js';
import { SqliteDurableJournal } from '@ppeng/agent-loop/full';
import { TaskStore } from './stores/task-store.js';
import type { CreateTaskInput } from './stores/task-store.js';
import { SelfHealStore } from './stores/self-heal-store.js';
import { MailStore } from './stores/mail-store.js';
import { ApprovalStore } from './stores/approval-store.js';
import { BackgroundJobStore } from './stores/background-job-store.js';
import { MiscStore } from './stores/misc-store.js';
import type { SurfaceWriteOpts } from './session/surface-store.js';
import { SessionStore } from './stores/session-store.js';
import type { CreateSessionInput, SessionMessageBodyHitRow } from './stores/session-store.js';
import type { SearchTextBackfillResult } from './storage/searchable-text.js';
import { ContextSnapshotStore } from './session/context-snapshot-store.js';
import type { ContextSnapshot, ContextSnapshotBlock } from './session/context-snapshots.js';
import { attachSnapshotRequestMetrics } from './runtime/snapshot-request-metrics.js';
import { StepInboxStore, type EnqueueSteerOptions, type InboxItem } from './session/step-inbox.js';
import { ImageAssetStore } from './stores/image-asset-store.js';
import { MediaDerivationStore } from './stores/media-derivation-store.js';
import type { MediaDerivationKind, MediaDerivationRecord } from './media/types.js';
import { AttachmentStore } from './stores/attachment-store.js';
import { ArtifactStore, type ArtifactIndexRecord } from './stores/artifact-store.js';
import { LibraryPageStore, type LibraryPageRecord, type LibraryPageRevisionRecord } from './stores/library-page-store.js';
import type { AttachmentRecord } from './ingestion/attachment-ingest-service.js';
import { BotStore } from './bots/bot-store.js';
import type { BotRecord, ListBotsOptions, UpdateBotInput } from './bots/types.js';
import {
  AgentCaseStore,
  type AgentCaseRecord,
  type InsertAgentCaseInput
} from './stores/agent-case-store.js';
import type {
  AgentSpec,
  ApprovalRecord,
  ApprovalStatus,
  BackgroundJobRecord,
  BackgroundJobStatus,
  ImageAssetRecord,
  MailRecord,
  MessageRole,
  SelfHealEventRecord,
  SelfHealRunRecord,
  SessionMessage,
  SessionRecord,
  TaskEvent,
  SessionMemoryEntry,
  TaskRecord,
  TaskStatus,
  WorkspaceRecord
} from './types.js';

// Re-export for backward compatibility
export type { CreateSessionInput } from './stores/session-store.js';

function sqliteTableExists(db: DatabaseSync, name: string): boolean {
  const row = db
    .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(name) as { ok: number } | undefined;
  return row != null;
}

function sqliteTableHasColumn(db: DatabaseSync, table: string, column: string): boolean {
  if (!sqliteTableExists(db, table)) return false;
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return cols.some((c) => c.name === column);
}

/** 64 MiB. Caps the WAL file after a checkpoint so a quiet DB does not keep a huge -wal. */
const JOURNAL_SIZE_LIMIT_BYTES = 67_108_864;
const INCREMENTAL_VACUUM_DEFAULT_PAGES = 256;
const INCREMENTAL_VACUUM_MAX_PAGES = 65_536;

type WalCheckpointStats = {
  walBusy: number;
  walLog: number;
  walCheckpointed: number;
};

function idleWalCheckpoint(): WalCheckpointStats {
  return { walBusy: 0, walLog: 0, walCheckpointed: 0 };
}

function busyWalCheckpoint(): WalCheckpointStats {
  return { walBusy: -1, walLog: 0, walCheckpointed: 0 };
}

function numberOrZero(value: number | undefined): number {
  return value ?? 0;
}

function walStatsFromRow(
  row: { busy?: number; log?: number; checkpointed?: number } | undefined
): WalCheckpointStats {
  return {
    walBusy: numberOrZero(row?.busy),
    walLog: numberOrZero(row?.log),
    walCheckpointed: numberOrZero(row?.checkpointed),
  };
}

/** Finite integer in [1, 65536]. Missing or non-finite values use the default page budget. */
function clampIncrementalPages(value: number | undefined): number {
  if (value == null || !Number.isFinite(value)) return INCREMENTAL_VACUUM_DEFAULT_PAGES;
  const pages = Math.trunc(value);
  if (pages < 1) return 1;
  if (pages > INCREMENTAL_VACUUM_MAX_PAGES) return INCREMENTAL_VACUUM_MAX_PAGES;
  return pages;
}

function userTableCount(db: DatabaseSync): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name != 'schema_version'`
    )
    .get() as { n: number };
  return row.n;
}

/**
 * Version without creating `schema_version`. Creating that table (or switching
 * to WAL) freezes `auto_vacuum`, so a brand-new file must be classified first.
 */
function schemaVersionIfPresent(db: DatabaseSync): number {
  if (!sqliteTableExists(db, 'schema_version')) return 0;
  const row = db.prepare(`SELECT MAX(version) AS v FROM schema_version`).get() as
    | { v: number | null }
    | undefined;
  return row?.v ?? 0;
}

export class SqliteStateStore {
  readonly dbPath: string;
  readonly db: DatabaseSync;
  readonly sidechats: SidechatStore;
  readonly durableJournal: SqliteDurableJournal;
  /**
   * Monotonic version counter bumped on every state-mutating call. Used by
   * the daemon to emit `ETag: W/"<version>"` on list endpoints so the
   * web-console can short-circuit unchanged polls with HTTP 304.
   *
   * Zero on a fresh DB; lifecycle is in-memory (process-local) — clients only
   * need to compare two consecutive responses, not survive restarts.
   */
  private _stateVersion = 0;
  private readonly memory: SessionMemoryBridge;
  private readonly tasks: TaskStore;
  private readonly selfHeal: SelfHealStore;
  private readonly mail: MailStore;
  private readonly approvals: ApprovalStore;
  private readonly jobs: BackgroundJobStore;
  private readonly misc: MiscStore;
  private readonly sessions: SessionStore;
  private readonly inbox: StepInboxStore;
  private readonly imageAssets: ImageAssetStore;
  private readonly mediaDerivations: MediaDerivationStore;
  private readonly attachments: AttachmentStore;
  private readonly artifacts: ArtifactStore;
  private readonly libraryPages: LibraryPageStore;
  private readonly agentCases: AgentCaseStore;
  private readonly bots: BotStore;
  private readonly contextSnapshots: ContextSnapshotStore;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    // `:memory:` must not touch the filesystem. dirname(':memory:') is '.' and existsSync would.
    if (dbPath !== ':memory:' && !existsSync(dirname(dbPath))) {
      mkdirSync(dirname(dbPath), { recursive: true });
    }

    this.db = new DatabaseSync(dbPath);
    // SessionMemoryBridge creates tables in its constructor. auto_vacuum freezes on that
    // first CREATE, so a brand-new file has to opt in before any other store touches it.
    this.enableIncrementalAutoVacuumOnNewFile();
    this.sidechats = new SidechatStore(this.db, dbPath);
    this.memory = new SessionMemoryBridge(this.db);
    this.tasks = new TaskStore(this.db);
    this.selfHeal = new SelfHealStore(this.db);
    this.mail = new MailStore(this.db);
    this.approvals = new ApprovalStore(this.db);
    this.jobs = new BackgroundJobStore(this.db);
    this.misc = new MiscStore(this.db);
    this.sessions = new SessionStore(this.db, dbPath);
    const closeDb = this.db.close.bind(this.db);
    this.db.close = () => {
      this.sessions.releaseWriterLocks();
      this.sidechats.releaseWorker();
      this.passiveCheckpointBeforeClose();
      closeDb();
    };
    this.inbox = new StepInboxStore(this.db);
    this.imageAssets = new ImageAssetStore(this.db);
    this.mediaDerivations = new MediaDerivationStore(this.db);
    this.attachments = new AttachmentStore(this.db);
    this.artifacts = new ArtifactStore(this.db);
    this.libraryPages = new LibraryPageStore(this.db);
    this.agentCases = new AgentCaseStore(this.db);
    this.bots = new BotStore(this.db);
    this.contextSnapshots = new ContextSnapshotStore(this.db);
    try {
      this.initialize();
      this.durableJournal = new SqliteDurableJournal(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  initialize(): void {
    this.assertCompatibleLegacySchema();
    // Before getCurrentSchemaVersion(): that call creates schema_version and freezes auto_vacuum.
    this.enableIncrementalAutoVacuumOnNewFile();
    const existingVersion = getCurrentSchemaVersion(this.db);
    if (existingVersion > LATEST_SCHEMA_VERSION) {
      throw new Error(`Database schema v${existingVersion} is newer than supported v${LATEST_SCHEMA_VERSION}; use a compatible release or restore a verified backup. No automatic downgrade is safe.`);
    }
    // Connection-level pragmas (must precede the first table touch):
    //   - WAL: better concurrency for read+write mix.
    //   - synchronous=NORMAL: safe under WAL, ~30-50% faster writes than FULL.
    //   - temp_store=MEMORY: small temp tables/indexes stay off-disk.
    //   - mmap_size=128MB: page cache fits the typical agent state file.
    //   - busy_timeout=5000: retry briefly when another writer holds the lock
    //     (avoids the bare `SQLITE_BUSY: database is locked` errors that bite
    //     concurrent test runs).
    //   - foreign_keys=ON: opt-in now so future schemas with FKs are enforced.
    //   - journal_size_limit=64MiB: truncate leftover WAL pages after checkpoint.
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;
      PRAGMA mmap_size = 134217728;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      PRAGMA journal_size_limit = ${JOURNAL_SIZE_LIMIT_BYTES};

      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        spec_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        task_id TEXT,
        workspace_id TEXT,
        parent_session_id TEXT,
        background INTEGER NOT NULL,
        summary TEXT,
        todo_json TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS session_messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        parts_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        seq INTEGER,
        key TEXT,
        surface_op TEXT DEFAULT 'append',
        replaces_start INTEGER,
        replaces_end INTEGER,
        reply_to_json TEXT
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        status TEXT NOT NULL,
        owner_agent_id TEXT,
        session_id TEXT,
        parent_task_id TEXT,
        workspace_id TEXT,
        blocked_by_json TEXT NOT NULL,
        artifacts_json TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS task_events (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        actor TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        status TEXT NOT NULL,
        reason TEXT NOT NULL,
        args_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        name TEXT NOT NULL,
        mode TEXT NOT NULL,
        source_path TEXT NOT NULL,
        root_path TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mailbox (
        id TEXT PRIMARY KEY,
        from_agent_id TEXT NOT NULL,
        to_agent_id TEXT NOT NULL,
        type TEXT NOT NULL,
        content TEXT NOT NULL,
        correlation_id TEXT,
        session_id TEXT,
        task_id TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        read_at TEXT
      );

      CREATE TABLE IF NOT EXISTS background_jobs (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        command TEXT NOT NULL,
        status TEXT NOT NULL,
        result TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);
      CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_agent ON sessions(agent_id);
      CREATE INDEX IF NOT EXISTS idx_messages_session ON session_messages(session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
      CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_task_id);
      CREATE INDEX IF NOT EXISTS idx_events_task ON task_events(task_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status);
      CREATE INDEX IF NOT EXISTS idx_workspaces_task ON workspaces(task_id);
      CREATE INDEX IF NOT EXISTS idx_mail_to_status ON mailbox(to_agent_id, status, created_at);
      CREATE INDEX IF NOT EXISTS idx_bg_jobs_status ON background_jobs(status, updated_at);
    `);
    // CREATE TABLE IF NOT EXISTS does not add columns to an existing pre-v12
    // session_messages (desktop after an FTS5 abort at schema v3). Indexing
    // seq/key in the same exec would throw `no such column: seq` before
    // applyMigrations can ALTER. sqlite_sequence is also absent until an
    // AUTOINCREMENT table exists — we never read it.
    this.ensureSessionMessageIndexes();
    // Tables that were historically created inside the ad-hoc migrate step
    // (image_assets, session_memory, scheduler_wake, self_heal_*, daemon_control)
    // are still part of the baseline so a fresh DB has them on startup; the
    // versioned migration framework then layers later schema changes on top.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS image_assets (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        source_type TEXT NOT NULL,
        source_url TEXT,
        local_rel_path TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        derived_from_json TEXT NOT NULL,
        retention_tier TEXT NOT NULL,
        kind TEXT NOT NULL,
        last_access_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_image_assets_session ON image_assets(session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_image_assets_sha ON image_assets(session_id, sha256);

      CREATE TABLE IF NOT EXISTS session_memory (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(session_id, scope, key)
      );
      CREATE INDEX IF NOT EXISTS idx_session_memory_session ON session_memory(session_id, scope);

      CREATE TABLE IF NOT EXISTS scheduler_wake (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_scheduler_wake_created ON scheduler_wake(created_at ASC);

      CREATE TABLE IF NOT EXISTS self_heal_runs (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        policy_json TEXT NOT NULL,
        task_id TEXT,
        session_id TEXT,
        workspace_id TEXT,
        worktree_branch TEXT,
        fix_iteration INTEGER NOT NULL DEFAULT 0,
        last_error_summary TEXT,
        last_test_output TEXT,
        merge_commit_sha TEXT,
        block_reason TEXT,
        stopped INTEGER NOT NULL DEFAULT 0,
        restart_requested_at TEXT,
        restart_ack_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_self_heal_runs_status ON self_heal_runs(status, updated_at);

      CREATE TABLE IF NOT EXISTS self_heal_events (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_self_heal_events_run ON self_heal_events(run_id, created_at);

      CREATE TABLE IF NOT EXISTS daemon_control (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS session_inbox (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        target TEXT NOT NULL,
        role TEXT NOT NULL,
        text TEXT NOT NULL,
        key TEXT,
        created_at TEXT NOT NULL,
        claimed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_session_inbox_claim
        ON session_inbox(session_id, target, claimed_at);
    `);
    // Versioned migrations (idempotent; each runs in its own transaction).
    applyMigrations(this.db);
    // Same boot, including a reopened v42 file: create auxiliary tables once and warm their memo sets.
    ensureAuxSchemas(this.db);
  }

  /**
   * Reclaim free pages and shrink the WAL. `:memory:` and a closed handle are a no-op.
   * `incremental_vacuum` is a no-op unless the file was created with `auto_vacuum=INCREMENTAL`.
   */
  compactStorage(options?: { incrementalPages?: number; truncateWal?: boolean }): WalCheckpointStats {
    if (this.dbPath === ':memory:' || !this.db.isOpen) return idleWalCheckpoint();
    const pages = clampIncrementalPages(options?.incrementalPages);
    this.db.exec(`PRAGMA incremental_vacuum(${pages})`);
    const mode = options?.truncateWal === false ? 'PASSIVE' : 'TRUNCATE';
    const stats = this.checkpointWal(mode);
    this.optimizeStorage();
    return stats;
  }

  /** Brand-new file only. An existing table or a non-zero schema version is left untouched. */
  private enableIncrementalAutoVacuumOnNewFile(): void {
    if (this.dbPath === ':memory:') return;
    if (userTableCount(this.db) !== 0) return;
    if (schemaVersionIfPresent(this.db) !== 0) return;
    this.db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
  }

  private passiveCheckpointBeforeClose(): void {
    if (this.dbPath === ':memory:' || !this.db.isOpen) return;
    try {
      this.db.exec('PRAGMA wal_checkpoint(PASSIVE)');
    } catch {
      /* ignore locked/readonly/closed */
    }
  }

  private checkpointWal(mode: 'PASSIVE' | 'TRUNCATE'): WalCheckpointStats {
    try {
      const row = this.db.prepare(`PRAGMA wal_checkpoint(${mode})`).get() as
        | { busy?: number; log?: number; checkpointed?: number }
        | undefined;
      return walStatsFromRow(row);
    } catch {
      return busyWalCheckpoint();
    }
  }

  private optimizeStorage(): void {
    try {
      this.db.exec('PRAGMA optimize');
    } catch {
      /* best-effort */
    }
  }

  private ensureSessionMessageIndexes(): void {
    if (sqliteTableHasColumn(this.db, 'session_messages', 'seq')) {
      this.db.exec(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_session_messages_seq ON session_messages(session_id, seq)`
      );
    }
    if (sqliteTableHasColumn(this.db, 'session_messages', 'key')) {
      this.db.exec(
        `CREATE INDEX IF NOT EXISTS idx_session_messages_key ON session_messages(session_id, key)`
      );
    }
  }

  private assertCompatibleLegacySchema(): void {
    const hasTasksTable = this.db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tasks'`)
      .get() as { name: string } | undefined;

    if (!hasTasksTable) {
      return;
    }

    const taskColumns = this.db.prepare(`PRAGMA table_info(tasks)`).all() as Array<{ name: string }>;
    const hasNewTaskSchema = taskColumns.some((column) => column.name === 'title');
    if (hasNewTaskSchema) {
      return;
    }

    throw new Error('Unsupported legacy tasks schema: refusing to delete existing state. Back up this database and migrate it explicitly before starting this release.');
  }

  upsertAgent(agent: AgentSpec): void {
    this.misc.upsertAgent(agent);
    this.bumpVersion();
  }

  listAgents(): AgentSpec[] {
    return this.misc.listAgents();
  }

  getAgent(id: string): AgentSpec | undefined {
    return this.misc.getAgent(id);
  }

  /** Current write-version. Equality across two reads ⇒ no state changes between. */
  get stateVersion(): number {
    return this._stateVersion;
  }

  private bumpVersion(): void {
    this._stateVersion += 1;
  }

  // ── Session + Message domain (delegated to SessionStore) ──

  createSession(input: CreateSessionInput): SessionRecord {
    const r = this.sessions.createSession(input);
    if(r.parentSessionId||r.metadata?.routineParentSessionId)new SourceLedger(this).inherit(r.id);
    this.bumpVersion();
    return r;
  }

  listSessions(): SessionRecord[] {
    return this.sessions.listSessions();
  }

  listIdleBackgroundSessions(modes: readonly string[]): SessionRecord[] {
    return this.sessions.listIdleBackgroundSessions(modes);
  }

  getSession(id: string): SessionRecord | undefined {
    return this.sessions.getSession(id);
  }

  updateSession(
    sessionId: string,
    patch: Partial<Omit<SessionRecord, 'id' | 'createdAt'>>
  ): SessionRecord {
    const r = this.sessions.updateSession(sessionId, patch);
    this.bumpVersion();
    return r;
  }

  deleteSession(sessionId: string): boolean {
    const ok = this.sessions.deleteSession(sessionId);
    if (ok) this.bumpVersion();
    return ok;
  }

  /** Copy of one prepared model view. Identical to the latest row is a no-op. */
  appendContextSnapshot(sessionId: string, blocks: readonly ContextSnapshotBlock[]): ContextSnapshot {
    const saved = this.contextSnapshots.append(sessionId, blocks);
    if (saved.created) this.bumpVersion();
    return saved.snapshot;
  }

  listContextSnapshots(sessionId: string): ContextSnapshot[] {
    return attachSnapshotRequestMetrics(this, sessionId, this.contextSnapshots.list(sessionId));
  }

  getLocalWriterId(sessionId: string): string | undefined { return this.sessions.getLocalWriterId(sessionId); }
  runWithWriter<T>(sessionId: string, runId: string, fn: () => Promise<T>): Promise<T> { return this.sessions.runWithWriter(sessionId, runId, fn); }
  runWithoutWriterScope<T>(fn: () => T): T { return this.sessions.runWithoutWriterScope(fn); }
  runWithMessageSource<T>(sessionId: string, sourceId: string, fn: () => Promise<T>): Promise<T> { return this.sessions.runWithMessageSource(sessionId,sourceId,fn); }
  runWithoutMessageSource<T>(fn: () => T): T { return this.sessions.runWithoutMessageSource(fn); }
  messageIdsForSource(sessionId: string, sourceId: string): string[] { return this.sessions.messageIdsForSource(sessionId,sourceId); }
  isWriterCurrent(sessionId: string, runId: string): boolean { return this.sessions.isWriterCurrent(sessionId, runId); }
  assertCurrentWriter(sessionId: string): void { this.sessions.assertCurrentWriter(sessionId); }
  isSessionWriterLive(sessionId: string): boolean { return this.sessions.isSessionWriterLive(sessionId); }
  get isOpen(): boolean { return this.db.isOpen; }
  getSchemaVersion(): number | undefined {
    const row = this.db.prepare('SELECT MAX(version) AS version FROM schema_version').get() as
      | { version?: number }
      | undefined;
    return Number.isInteger(row?.version) ? row!.version : undefined;
  }
  transaction<T>(fn: () => T): T { return this.sessions.transaction(fn); }
  savepoint<T>(name: string, fn: () => T): T { return this.sessions.savepoint(name, fn); }
  countActiveSessions(): number { return this.sessions.countActiveSessions(); }
  listRunningSessionIdsWithoutPendingApproval(): string[] {
    return this.sessions.listRunningSessionIdsWithoutPendingApproval();
  }
  listCanonicalBotSessionIds(botIds: readonly string[]): string[] {
    return this.sessions.listCanonicalBotSessionIds(botIds);
  }
  getVisibleAssistantTextSeq(sessionId: string, messageId: string): number | undefined {
    return this.sessions.getVisibleAssistantTextSeq(sessionId, messageId);
  }
  listRoutineSummaryLinks(mainSessionId: string): Map<string, string> {
    return this.sessions.listRoutineSummaryLinks(mainSessionId);
  }
  searchSessionMessageBodies(
    sessionIds: readonly string[],
    needleLower: string,
    limit: number
  ): SessionMessageBodyHitRow[] {
    return this.sessions.searchSessionMessageBodies(sessionIds, needleLower, limit);
  }
  listRunningBackgroundJobs(): Array<{ id: string; sessionId: string }> {
    const rows = this.db
      .prepare(`SELECT id, session_id FROM background_jobs WHERE status = 'running'`)
      .all() as Array<{ id: string; session_id: string }>;
    return rows.map((row) => ({ id: String(row.id), sessionId: String(row.session_id) }));
  }
  backfillSearchText(opts?: { batchSize?: number }): SearchTextBackfillResult {
    return this.sessions.backfillSearchText(opts);
  }

  claimWriter(sessionId: string, runId: string): void {
    this.sessions.claimWriter(sessionId, runId);
    this.bumpVersion();
  }

  releaseWriter(sessionId: string, runId: string): void {
    this.sessions.releaseWriter(sessionId, runId);
    this.bumpVersion();
  }

  appendMessage(
    sessionId: string,
    role: MessageRole,
    parts: SessionMessage['parts'],
    opts?: SurfaceWriteOpts
  ): SessionMessage {
    const r = this.sessions.appendMessage(sessionId, role, parts, opts);
    this.bumpVersion();
    return r;
  }

  /** Keep the remaining parts of one message, or delete the row when none remain. Refreshes the history index. */
  rewriteMessageParts(sessionId: string, messageId: string, parts: SessionMessage['parts']): boolean {
    const changed = this.sessions.rewriteMessageParts(sessionId, messageId, parts);
    if (changed) this.bumpVersion();
    return changed;
  }

  appendReplacement(
    sessionId: string,
    input: {
      startSeq: number;
      endSeq: number;
      role: MessageRole;
      parts: SessionMessage['parts'];
      key?: string;
      expectedWriterRunId?: string;
    }
  ): SessionMessage {
    const r = this.sessions.appendReplacement(sessionId, input);
    this.bumpVersion();
    return r;
  }

  hideByKey(sessionId: string, key: string, opts?: { expectedWriterRunId?: string }): number {
    const n = this.sessions.hideByKey(sessionId, key, opts);
    if (n > 0) this.bumpVersion();
    return n;
  }

  hideRange(
    sessionId: string,
    startSeq: number,
    endSeq: number,
    opts?: { expectedWriterRunId?: string }
  ): SessionMessage {
    const r = this.sessions.hideRange(sessionId, startSeq, endSeq, opts);
    this.bumpVersion();
    return r;
  }

  foldMessages(sessionId: string): SessionMessage[] {
    return this.sessions.foldMessages(sessionId);
  }

  listSurfaceNodes(sessionId: string) {
    return this.sessions.listSurfaceNodes(sessionId);
  }

  copyWalPrefix(fromId: string, toId: string, endSeq: number): number {
    const n = this.sessions.copyWalPrefix(fromId, toId, endSeq);
    if (n > 0) this.bumpVersion();
    return n;
  }

  listMessages(sessionId: string): SessionMessage[] {
    return this.sessions.listMessages(sessionId);
  }

  listVisibleMessagesPage(sessionId: string, opts?: { limit?: number; beforeSeq?: number }) {
    return this.sessions.listVisibleMessagesPage(sessionId, opts);
  }

  hasAssistantOrToolMessage(sessionId: string): boolean {
    return this.sessions.hasAssistantOrToolMessage(sessionId);
  }

  listHistory(sessionId: string, options?: import('./session/history/types.js').HistoryOptions) {
    return this.sessions.listHistory(sessionId, options);
  }

  readHistory(sessionId: string, seq: number, before?: number, after?: number) {
    return this.sessions.readHistory(sessionId, seq, before, after);
  }

  readHistoryById(sessionId: string, messageId: string) {
    return this.sessions.readHistoryById(sessionId, messageId);
  }

  searchHistoryMessages(opts: { sessionIds: string[]; query: string; limit: number }) {
    return this.sessions.searchHistoryMessages(opts);
  }

  validateMessageQuote(sessionId: string, role: MessageRole, raw: unknown) { return this.sessions.quoteForAppend(sessionId, role, raw); }

  enqueueSteer(sessionId: string, text: string, opts?: EnqueueSteerOptions): InboxItem {
    return this.transaction(() => {
    this.assertCurrentWriter(sessionId);
    const r = this.inbox.enqueue(sessionId, text, opts);
    this.bumpVersion();
    return r;
    });
  }

  claimInbox(sessionId: string, target: 'next-step' | 'next-run'): InboxItem[] {
    return this.transaction(() => {
    this.assertCurrentWriter(sessionId);
    const r = this.inbox.claim(sessionId, target);
    if (r.length > 0) this.bumpVersion();
    return r;
    });
  }

  listUnclaimedInbox(sessionId: string): InboxItem[] {
    return this.inbox.listUnclaimed(sessionId);
  }

  getUnclaimedInbox(sessionId: string, itemId: string): InboxItem | undefined {
    return this.inbox.getUnclaimed(sessionId, itemId);
  }

  updateUnclaimedInbox(sessionId: string, itemId: string, text: string): InboxItem | undefined {
    const r = this.inbox.updateUnclaimed(sessionId, itemId, text);
    if (r) this.bumpVersion();
    return r;
  }

  removeUnclaimedInbox(sessionId: string, itemId: string): boolean {
    const ok = this.inbox.removeUnclaimed(sessionId, itemId);
    if (ok) this.bumpVersion();
    return ok;
  }

  // ── Image Asset domain (delegated to ImageAssetStore) ──

  createImageAsset(asset: ImageAssetRecord): ImageAssetRecord {
    const r = this.imageAssets.createImageAsset(asset);
    this.bumpVersion();
    return r;
  }

  getImageAsset(id: string): ImageAssetRecord | undefined {
    return this.imageAssets.getImageAsset(id);
  }

  listImageAssetsForSession(sessionId: string): ImageAssetRecord[] {
    return this.imageAssets.listImageAssetsForSession(sessionId);
  }

  updateImageAsset(
    id: string,
    patch: Partial<Pick<ImageAssetRecord, 'retentionTier' | 'lastAccessAt' | 'localRelPath' | 'sizeBytes' | 'mimeType'>>
  ): ImageAssetRecord {
    const r = this.imageAssets.updateImageAsset(id, patch);
    this.bumpVersion();
    return r;
  }

  deleteImageAsset(id: string): void {
    this.imageAssets.deleteImageAsset(id);
    this.bumpVersion();
  }

  getMediaDerivation(sha256: string, kind: MediaDerivationKind, variantKey: string): MediaDerivationRecord | undefined {
    return this.mediaDerivations.get(sha256, kind, variantKey);
  }

  upsertMediaDerivation(record: MediaDerivationRecord): MediaDerivationRecord {
    const stored = this.mediaDerivations.upsert(record);
    this.bumpVersion();
    return stored;
  }

  listMediaDerivationsForSession(sessionId: string): MediaDerivationRecord[] {
    return this.mediaDerivations.listBySession(sessionId);
  }

  mediaDerivationRevisionForSession(sessionId: string): string {
    return this.mediaDerivations.latestRevisionForSession(sessionId);
  }

  evictMediaDerivationsForSession(
    sessionId: string,
    maxBytes: number,
    stateDir: string
  ): { removed: number; freedBytes: number } {
    const evicted = this.mediaDerivations.evictSessionLru(sessionId, maxBytes, stateDir);
    if (evicted.removed > 0) this.bumpVersion();
    return evicted;
  }

  pruneExpiredMediaDerivations(stateDir: string, nowMs?: number): { removed: number } {
    const pruned = this.mediaDerivations.pruneExpired(stateDir, nowMs);
    if (pruned.removed > 0) this.bumpVersion();
    return pruned;
  }

  createAttachment(row: AttachmentRecord): AttachmentRecord {
    const r = this.attachments.createAttachment(row);
    this.bumpVersion();
    return r;
  }

  getAttachment(id: string): AttachmentRecord | undefined {
    return this.attachments.getAttachment(id);
  }

  listSentAttachments(sessionId: string) {
    const result = new Map<string, import('./stores/attachment-store.js').SentAttachment>();
    for (const ref of this.attachments.sentReferences(sessionId)) {
      if (result.has(ref.id) || !sharedMessageVisible(this, sessionId, ref)) continue;
      const { seq: _seq, ...entry } = ref;
      result.set(entry.id, entry);
    }
    return [...result.values()];
  }

  listAttachmentsForSession(sessionId: string): AttachmentRecord[] {
    return this.attachments.listAttachmentsForSession(sessionId);
  }

  createArtifactIndex(row: ArtifactIndexRecord): ArtifactIndexRecord {
    const r = this.artifacts.createArtifactIndex(row);
    this.bumpVersion();
    return r;
  }

  getArtifactIndex(id: string): ArtifactIndexRecord | undefined {
    return this.artifacts.getArtifactIndex(id);
  }

  listArtifactsForSession(sessionId: string): ArtifactIndexRecord[] {
    return this.artifacts.listArtifactsForSession(sessionId);
  }

  insertLibraryPage(row: LibraryPageRecord): LibraryPageRecord {
    const r = this.libraryPages.insertPage(row);
    this.bumpVersion();
    return r;
  }

  updateLibraryPage(row: LibraryPageRecord): LibraryPageRecord {
    const r = this.libraryPages.updatePage(row);
    this.bumpVersion();
    return r;
  }

  rotateLibraryPageShare(id: string, shareId: string): LibraryPageRecord | undefined {
    const r = this.libraryPages.rotateShareId(id, shareId);
    if (r) this.bumpVersion();
    return r;
  }

  deleteLibraryPage(id: string): boolean {
    const deleted = this.libraryPages.deletePage(id);
    if (deleted) this.bumpVersion();
    return deleted;
  }

  getLibraryPage(id: string): LibraryPageRecord | undefined {
    return this.libraryPages.getPage(id);
  }

  getLibraryPageByShareId(shareId: string): LibraryPageRecord | undefined {
    return this.libraryPages.getPageByShareId(shareId);
  }

  listLibraryPages(): LibraryPageRecord[] {
    return this.libraryPages.listPages();
  }

  insertLibraryPageRevision(row: LibraryPageRevisionRecord): void {
    this.libraryPages.insertRevision(row);
  }

  listLibraryPageRevisions(pageId: string): Array<{ revision: number; createdAt: string; title: string }> {
    return this.libraryPages.listRevisions(pageId);
  }

  getLibraryPageRevision(pageId: string, revision: number): LibraryPageRevisionRecord | undefined {
    return this.libraryPages.getRevision(pageId, revision);
  }

  deleteLibraryPageRevisionsForPage(pageId: string): void {
    this.libraryPages.deleteRevisionsForPage(pageId);
  }

  // ── Task domain (delegated to TaskStore) ──

  createTask(input: CreateTaskInput): TaskRecord {
    const r = this.tasks.createTask(input);
    this.bumpVersion();
    return r;
  }

  listTasks(filter?: { status?: TaskStatus }): TaskRecord[] {
    return this.tasks.listTasks(filter);
  }

  listChildTasks(parentTaskId: string): TaskRecord[] {
    return this.tasks.listChildTasks(parentTaskId);
  }

  getTask(id: string): TaskRecord | undefined {
    return this.tasks.getTask(id);
  }

  updateTask(taskId: string, patch: Partial<Omit<TaskRecord, 'id' | 'createdAt'>>): TaskRecord {
    return this.transaction(() => {
    const sessionId = this.tasks.getTask(taskId)?.sessionId;
    if (sessionId) this.assertCurrentWriter(sessionId);
    const r = this.tasks.updateTask(taskId, patch);
    this.bumpVersion();
    return r;
    });
  }

  appendEvent(input: Omit<TaskEvent, 'id' | 'createdAt'> & { createdAt?: string }): TaskEvent {
    const r = this.tasks.appendEvent(input);
    this.bumpVersion();
    return r;
  }

  listEvents(taskId: string): TaskEvent[] {
    return this.tasks.listEvents(taskId);
  }

  createApproval(
    input: Omit<ApprovalRecord, 'id' | 'status' | 'createdAt' | 'updatedAt'> & { idempotencyKey?: string }
  ): ApprovalRecord {
    return this.transaction(() => {
    this.assertCurrentWriter(input.sessionId);
    const session = this.getSession(input.sessionId);
    const deadline = unattendedApprovalDeadline(readApprovalWake(session?.metadata));
    const r = this.approvals.createApproval({
      ...input,
      expiresAt: input.expiresAt ?? deadline.expiresAt,
      wakeSource: input.wakeSource ?? deadline.wakeSource
    });
    this.bumpVersion();
    return r;
    });
  }

  listApprovals(filter?: { status?: ApprovalStatus }): ApprovalRecord[] {
    return this.approvals.listApprovals(filter);
  }

  getApproval(id: string): ApprovalRecord | undefined {
    return this.approvals.getApproval(id);
  }

  updateApproval(id: string, status: ApprovalStatus): ApprovalRecord {
    const r = this.approvals.updateApproval(id, status);
    this.bumpVersion();
    return r;
  }

  markApprovalExpired(id: string, expireReason: string): ApprovalRecord | undefined {
    const r = this.approvals.markApprovalExpired(id, expireReason);
    this.bumpVersion();
    return r;
  }

  deleteApproval(id: string): void {
    this.approvals.deleteApproval(id);
    this.bumpVersion();
  }

  createWorkspace(workspace: WorkspaceRecord): WorkspaceRecord {
    const r = this.misc.createWorkspace(workspace);
    this.bumpVersion();
    return r;
  }

  listWorkspaces(): WorkspaceRecord[] {
    return this.misc.listWorkspaces();
  }

  getWorkspace(id: string): WorkspaceRecord | undefined {
    return this.misc.getWorkspace(id);
  }

  createMail(input: Omit<MailRecord, 'id' | 'status' | 'createdAt' | 'readAt'>): MailRecord {
    const r = this.mail.createMail(input);
    this.bumpVersion();
    return r;
  }

  listMailbox(agentId: string, onlyPending = false): MailRecord[] {
    return this.mail.listMailbox(agentId, onlyPending);
  }

  /** Recent mailbox rows for team visualization (newest first). */
  listAllMailbox(options?: { limit?: number }): MailRecord[] {
    return this.mail.listAllMailbox(options);
  }

  countPendingMailboxByRecipient(): { total: number; byRecipientAgentId: Record<string, number> } {
    return this.mail.countPendingMailboxByRecipient();
  }

  markMailRead(id: string): MailRecord {
    const r = this.mail.markMailRead(id);
    this.bumpVersion();
    return r;
  }

  createBackgroundJob(input: Omit<BackgroundJobRecord, 'id' | 'createdAt' | 'updatedAt'>): BackgroundJobRecord {
    const r = this.jobs.createBackgroundJob(input);
    this.bumpVersion();
    return r;
  }

  listBackgroundJobs(sessionId?: string): BackgroundJobRecord[] {
    return this.jobs.listBackgroundJobs(sessionId);
  }

  getBackgroundJob(id: string): BackgroundJobRecord | undefined {
    return this.jobs.getBackgroundJob(id);
  }

  // ── Session Memory (delegated to SessionMemoryBridge → AgentMemoryStore) ──

  upsertSessionMemory(input: Parameters<SessionMemoryBridge['upsertSessionMemory']>[0]): SessionMemoryEntry {
    const r = this.memory.upsertSessionMemory(input);
    this.bumpVersion();
    return r;
  }

  getSessionMemoryEntry(id: string): SessionMemoryEntry | undefined {
    return this.memory.getSessionMemoryEntry(id);
  }

  listSessionMemory(sessionId: string, scope?: SessionMemoryEntry['scope']): SessionMemoryEntry[] {
    return this.memory.listSessionMemory(sessionId, scope);
  }

  deleteSessionMemory(sessionId: string, scope: SessionMemoryEntry['scope'], key: string): boolean {
    const r = this.memory.deleteSessionMemory(sessionId, scope, key);
    this.bumpVersion();
    return r;
  }

  copySessionMemory(
    fromSessionId: string,
    toSessionId: string,
    scope: SessionMemoryEntry['scope'],
    keyFilter?: (key: string) => boolean
  ): number {
    const r = this.memory.copySessionMemory(fromSessionId, toSessionId, scope, keyFilter);
    this.bumpVersion();
    return r;
  }

  enqueueSchedulerWake(sessionId: string, reason: string): void {
    this.misc.enqueueSchedulerWake(sessionId, reason);
    this.bumpVersion();
  }

  /** Returns distinct session ids in FIFO order (by first enqueue time per id in this batch). */
  dequeueSchedulerWakes(limit = 32): string[] {
    return this.misc.dequeueSchedulerWakes(limit);
  }

  // ── Self-heal domain (delegated to SelfHealStore) ──

  createSelfHealRun(input: { policy: SelfHealRunRecord['policy'] }): SelfHealRunRecord {
    const r = this.selfHeal.createSelfHealRun(input);
    this.bumpVersion();
    return r;
  }

  getSelfHealRun(id: string): SelfHealRunRecord | undefined {
    return this.selfHeal.getSelfHealRun(id);
  }

  listSelfHealRuns(options?: { limit?: number }): SelfHealRunRecord[] {
    return this.selfHeal.listSelfHealRuns(options);
  }

  listActiveSelfHealRuns(): SelfHealRunRecord[] {
    return this.selfHeal.listActiveSelfHealRuns();
  }

  updateSelfHealRun(
    id: string,
    patch: Partial<
      Omit<SelfHealRunRecord, 'id' | 'createdAt' | 'policy'> & { policy?: SelfHealRunRecord['policy'] }
    >
  ): SelfHealRunRecord {
    const r = this.selfHeal.updateSelfHealRun(id, patch);
    this.bumpVersion();
    return r;
  }

  appendSelfHealEvent(input: { runId: string; kind: string; payload?: Record<string, unknown> }): SelfHealEventRecord {
    const r = this.selfHeal.appendSelfHealEvent(input);
    this.bumpVersion();
    return r;
  }

  listSelfHealEvents(runId: string, limit = 200): SelfHealEventRecord[] {
    return this.selfHeal.listSelfHealEvents(runId, limit);
  }

  setDaemonControl(key: string, value: unknown): void {
    this.misc.setDaemonControl(key, value);
    this.bumpVersion();
  }

  getDaemonControl<T>(key: string): T | undefined {
    return this.misc.getDaemonControl<T>(key);
  }

  deleteDaemonControl(key: string): void {
    this.misc.deleteDaemonControl(key);
    this.bumpVersion();
  }

  listDaemonControlByPrefix<T>(prefix: string): T[] {
    return this.misc.listDaemonControlByPrefix<T>(prefix);
  }

  updateBackgroundJob(id: string, status: BackgroundJobStatus, result?: string): BackgroundJobRecord {
    const r = this.jobs.updateBackgroundJob(id, status, result);
    this.bumpVersion();
    return r;
  }

  touchSessionMemory(id: string): SessionMemoryEntry | undefined {
    const r = this.memory.touchSessionMemory(id);
    this.bumpVersion();
    return r;
  }

  listSessionMemoryByRelevance(
    sessionId: string,
    scope?: SessionMemoryEntry['scope'],
    limit?: number,
  ): SessionMemoryEntry[] {
    return this.memory.listSessionMemoryByRelevance(sessionId, scope, limit);
  }

  consolidateSessionMemory(
    sessionId: string,
    scope: SessionMemoryEntry['scope'],
    keys: string[],
    newKey: string,
    consolidatedValue: string,
    importance?: number,
  ): SessionMemoryEntry | undefined {
    const r = this.memory.consolidateSessionMemory(sessionId, scope, keys, newKey, consolidatedValue, importance);
    this.bumpVersion();
    return r;
  }

  calculateDecayedRelevance(
    entry: SessionMemoryEntry,
    options?: { halfLifeHours?: number; now?: Date },
  ): number {
    return this.memory.calculateDecayedRelevance(entry, options);
  }

  listSessionMemoryByDecayedRelevance(
    sessionId: string,
    scope?: SessionMemoryEntry['scope'],
    options?: { limit?: number; halfLifeHours?: number },
  ): Array<SessionMemoryEntry & { decayedRelevance: number }> {
    return this.memory.listSessionMemoryByDecayedRelevance(sessionId, scope, options);
  }

  // ── Agent evolving cases (FTS + optional embeddings) ──

  insertAgentCase(input: InsertAgentCaseInput): AgentCaseRecord {
    const r = this.agentCases.insert(input);
    this.bumpVersion();
    return r;
  }

  getAgentCaseStore(): AgentCaseStore {
    return this.agentCases;
  }

  bumpAgentCaseConfidence(id: string, delta: number): void {
    this.agentCases.bumpConfidence(id, delta);
    this.bumpVersion();
  }

  incrementAgentCaseRecall(id: string): void {
    this.agentCases.incrementRecall(id);
    this.bumpVersion();
  }

  agentMemory(): AgentMemoryStore {
    return this.memory.agentMemory;
  }

  orchestrator(): OrchestratorStore {
    return new OrchestratorStore(this.db);
  }

  swarm(): SwarmStore {
    return new SwarmStore(this.db);
  }

  goal(): GoalStore {
    return new GoalStore(this.db);
  }

  projects(): ProjectStore {
    return new ProjectStore(this.db);
  }

  cloudFolders(): CloudFolderStore {
    return new CloudFolderStore(this.db);
  }

  teams(): TeamPlanStore {
    return new TeamPlanStore(this.db);
  }

  capabilities(): CapabilityStore {
    return new CapabilityStore(this.db);
  }

  auth(): AuthStore {
    return new AuthStore(this.db);
  }

  resourceOwners(): ResourceOwnerStore {
    return new ResourceOwnerStore(this.db);
  }

  stepInbox(): StepInboxStore {
    return this.inbox;
  }

  listBotRoomsRaw(): Array<{ id: string; data: string }> {
    if (!sqliteTableExists(this.db, 'bot_rooms')) return [];
    return this.db.prepare('SELECT id, data FROM bot_rooms').all() as Array<{ id: string; data: string }>;
  }

  hasActiveBotRoomTurn(roomId: string): boolean {
    if (!sqliteTableExists(this.db, 'bot_room_turns')) return false;
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM bot_room_turns WHERE room_id = ? AND status IN ('queued', 'running', 'waiting_approval') LIMIT 1")
        .get(roomId)
    );
  }

  updateBotRoomRaw(roomId: string, dataJson: string): void {
    this.db.prepare('UPDATE bot_rooms SET data = ? WHERE id = ?').run(dataJson, roomId);
    this.bumpVersion();
  }

  deleteBotHard(botId: string): void {
    if (sqliteTableExists(this.db, 'bot_functional_members')) {
      this.db.prepare('DELETE FROM bot_functional_members WHERE bot_id = ?').run(botId);
    }
    this.updateBot(botId, { hidden: true });
    this.db.prepare('DELETE FROM bots WHERE id = ?').run(botId);
    this.bumpVersion();
  }

  botStore(): BotStore {
    return this.bots;
  }

  createBot(bot: BotRecord): BotRecord {
    const r = this.bots.insert(bot);
    this.bumpVersion();
    return r;
  }

  getBot(id: string): BotRecord | undefined {
    return this.bots.get(id);
  }

  getBotByName(name: string): BotRecord | undefined {
    return this.bots.getByName(name);
  }

  getBotByCanonicalSessionId(sessionId: string): BotRecord | undefined {
    return this.bots.getByCanonicalSessionId(sessionId);
  }

  listBots(opts?: ListBotsOptions): BotRecord[] {
    return this.bots.list(opts);
  }

  countBots(opts?: ListBotsOptions): number {
    return this.bots.count(opts);
  }

  updateBot(id: string, patch: UpdateBotInput & { canonicalSessionId?: string }): BotRecord {
    const r = this.bots.update(id, patch);
    this.bumpVersion();
    return r;
  }
}
