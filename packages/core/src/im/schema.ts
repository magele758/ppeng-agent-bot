import type { DatabaseSync } from 'node:sqlite';

const initialized = new WeakSet<object>();

/** Idempotently creates the small set of tables used by the IM fabric. */
export function ensureImSchema(db: DatabaseSync): void {
  if (initialized.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS im_channels (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      space_id TEXT,
      parent_channel_id TEXT,
      owner_id TEXT NOT NULL,
      topic_status TEXT NOT NULL DEFAULT 'open',
      accepted_event_id TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS im_channels_owner ON im_channels(owner_id);
    CREATE INDEX IF NOT EXISTS im_channels_space ON im_channels(space_id);

    CREATE TABLE IF NOT EXISTS im_participants (
      channel_id TEXT NOT NULL,
      participant_id TEXT NOT NULL,
      participant_kind TEXT NOT NULL,
      membership_epoch INTEGER NOT NULL DEFAULT 1,
      acl_scopes TEXT NOT NULL DEFAULT '[]',
      role TEXT NOT NULL DEFAULT 'member',
      active INTEGER NOT NULL DEFAULT 1,
      last_read_seq INTEGER NOT NULL DEFAULT 0,
      mute_policy TEXT NOT NULL DEFAULT 'all',
      joined_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(channel_id, participant_id)
    );
    CREATE INDEX IF NOT EXISTS im_participants_active ON im_participants(channel_id, active);

    CREATE TABLE IF NOT EXISTS im_events (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      idempotency_key TEXT NOT NULL DEFAULT '',
      sender_id TEXT NOT NULL,
      sender_kind TEXT NOT NULL,
      kind TEXT NOT NULL,
      visibility TEXT NOT NULL DEFAULT 'public',
      body TEXT NOT NULL,
      structured_data TEXT NOT NULL DEFAULT '{}',
      evidence_refs TEXT NOT NULL DEFAULT '[]',
      provenance TEXT NOT NULL,
      causal TEXT NOT NULL,
      reply_to_event_id TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(channel_id, seq)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS im_events_channel_idem
      ON im_events(channel_id, idempotency_key) WHERE idempotency_key <> '';
    CREATE INDEX IF NOT EXISTS im_events_channel_seq ON im_events(channel_id, seq);

    CREATE TABLE IF NOT EXISTS im_shared_memories (
      id TEXT PRIMARY KEY,
      principal_id TEXT NOT NULL,
      scope_kind TEXT NOT NULL,
      scope_id TEXT NOT NULL DEFAULT '',
      mem_key TEXT NOT NULL,
      value TEXT NOT NULL,
      verification_state TEXT NOT NULL DEFAULT 'unverified',
      source_channel_id TEXT,
      source_event_seq INTEGER,
      evidence_refs TEXT NOT NULL DEFAULT '[]',
      author_id TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(principal_id, scope_kind, scope_id, mem_key)
    );
    CREATE INDEX IF NOT EXISTS im_shared_memories_scope
      ON im_shared_memories(principal_id, scope_kind, scope_id);
  `);
  initialized.add(db);
}
