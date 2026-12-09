-- schema v43 snapshot: context_snapshot_blobs deduplication, before session_messages.search_text lean FTS (v44)
-- seeded from b31b70e824e609ab92b9c1a037fa8ee111d7fcb8 by scripts/migration-fixtures/generate.mjs (regenerate, do not edit)
-- seed ids: {"version":43,"chatId":"session_fe03104e72ea439fb6331994bb988fc6","taskId":"task_ae97c59d5b5143baab50a0d2c2585d56","taskSessionId":"session_cdfd61303ea2485bb7ed80959a8357eb","approvalId":"approval_668ed4ce35f54762b39a8b947100d92a","bots":{"researcher":{"id":"researcher","agentId":"researcher","sessionId":"session_bac063f223ca44d18f447d59bb5245cb"},"planner":{"id":"planner","agentId":"planner","sessionId":"session_0171a25e2fd241219e5ccdee9dce2efc"},"childSessionId":"session_ed29db23cc5042b8a37d44fddce80930"}}
PRAGMA foreign_keys=OFF;
BEGIN;
CREATE TABLE agent_cases (
          id TEXT PRIMARY KEY,
          namespace TEXT,
          session_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          task_fingerprint TEXT NOT NULL,
          outcome TEXT NOT NULL CHECK(outcome IN ('success','failure','partial')),
          signals_json TEXT,
          what_worked TEXT,
          what_failed TEXT,
          pivot_hint TEXT,
          applicable_when TEXT,
          not_applicable_when TEXT,
          confidence REAL NOT NULL DEFAULT 0.5 CHECK(confidence BETWEEN 0 AND 1),
          source TEXT NOT NULL CHECK(source IN ('reviewer','manual','import')),
          embedding_json TEXT,
          recall_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          extra_json TEXT NOT NULL DEFAULT '{}'
        , status TEXT NOT NULL DEFAULT 'active', half_life_days REAL NOT NULL DEFAULT 30, expires_at TEXT);
CREATE TABLE agent_memory (
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL DEFAULT 'session.scratch',
          namespace TEXT NOT NULL DEFAULT 'default',
          key TEXT NOT NULL,
          value TEXT NOT NULL,
          user_id TEXT,
          tenant_id TEXT,
          session_id TEXT,
          importance REAL NOT NULL DEFAULT 0.5,
          source TEXT,
          confidence TEXT NOT NULL DEFAULT 'medium',
          expires_at TEXT,
          access_count INTEGER NOT NULL DEFAULT 0,
          last_access_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        , agent_id TEXT);
INSERT INTO "agent_memory" ("id", "scope", "namespace", "key", "value", "user_id", "tenant_id", "session_id", "importance", "source", "confidence", "expires_at", "access_count", "last_access_at", "created_at", "updated_at", "agent_id") VALUES ('amem_1e09828f7e60457fb543cb8311843b84', 'user.memory', 'default', 'shared-pref', 'prefers short answers (general chat)', 'u1', NULL, 'session_fe03104e72ea439fb6331994bb988fc6', 0.5, NULL, 'medium', NULL, 0, '2026-12-09T03:53:09.750Z', '2026-12-09T03:53:09.750Z', '2026-12-09T03:53:09.750Z', NULL);
INSERT INTO "agent_memory" ("id", "scope", "namespace", "key", "value", "user_id", "tenant_id", "session_id", "importance", "source", "confidence", "expires_at", "access_count", "last_access_at", "created_at", "updated_at", "agent_id") VALUES ('amem_c62780356e65480fa719c4a7febab6aa', 'user.memory', 'default', 'global-pref', 'timezone UTC (no session)', 'u1', NULL, NULL, 0.5, NULL, 'medium', NULL, 0, '2026-12-09T03:53:09.750Z', '2026-12-09T03:53:09.750Z', '2026-12-09T03:53:09.750Z', NULL);
INSERT INTO "agent_memory" ("id", "scope", "namespace", "key", "value", "user_id", "tenant_id", "session_id", "importance", "source", "confidence", "expires_at", "access_count", "last_access_at", "created_at", "updated_at", "agent_id") VALUES ('amem_a407451722134789bf9557df50a2bcc9', 'session.long', 'default', 'chat-long', 'plain chat long note', NULL, NULL, 'session_fe03104e72ea439fb6331994bb988fc6', 0.5, NULL, 'medium', NULL, 0, '2026-12-09T03:53:09.750Z', '2026-12-09T03:53:09.750Z', '2026-12-09T03:53:09.750Z', NULL);
INSERT INTO "agent_memory" ("id", "scope", "namespace", "key", "value", "user_id", "tenant_id", "session_id", "importance", "source", "confidence", "expires_at", "access_count", "last_access_at", "created_at", "updated_at", "agent_id") VALUES ('amem_87cbe4b347fb4381a2fd3ef69b99f83e', 'user.memory', 'default', 'bot-pref', 'likes tea (written by Researcher)', 'u1', NULL, 'session_bac063f223ca44d18f447d59bb5245cb', 0.5, NULL, 'medium', NULL, 0, '2026-12-09T03:53:09.752Z', '2026-12-09T03:53:09.752Z', '2026-12-09T03:53:09.752Z', NULL);
INSERT INTO "agent_memory" ("id", "scope", "namespace", "key", "value", "user_id", "tenant_id", "session_id", "importance", "source", "confidence", "expires_at", "access_count", "last_access_at", "created_at", "updated_at", "agent_id") VALUES ('amem_abc73e892ef34d34855d1950488b5cba', 'user.memory', 'default', 'bot-child-pref', 'cites sources (Researcher subagent)', 'u1', NULL, 'session_ed29db23cc5042b8a37d44fddce80930', 0.5, NULL, 'medium', NULL, 0, '2026-12-09T03:53:09.752Z', '2026-12-09T03:53:09.752Z', '2026-12-09T03:53:09.752Z', NULL);
INSERT INTO "agent_memory" ("id", "scope", "namespace", "key", "value", "user_id", "tenant_id", "session_id", "importance", "source", "confidence", "expires_at", "access_count", "last_access_at", "created_at", "updated_at", "agent_id") VALUES ('amem_5c002c3fc0834bc09d921f3d98c3a2e7', 'session.long', 'default', 'bot-long', 'Researcher long note', NULL, NULL, 'session_bac063f223ca44d18f447d59bb5245cb', 0.5, NULL, 'medium', NULL, 0, '2026-12-09T03:53:09.752Z', '2026-12-09T03:53:09.752Z', '2026-12-09T03:53:09.752Z', NULL);
CREATE TABLE agent_memory_embedding (
          memory_id TEXT PRIMARY KEY,
          model TEXT,
          embedding_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
CREATE TABLE agent_memory_sources(memory_id TEXT PRIMARY KEY, refs_json TEXT NOT NULL);
CREATE TABLE agent_waits(id TEXT PRIMARY KEY,owner_key TEXT NOT NULL,status TEXT NOT NULL,payload TEXT NOT NULL);
CREATE TABLE agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        spec_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
INSERT INTO "agents" ("id", "name", "role", "spec_json", "created_at", "updated_at") VALUES ('general', 'General', 'assistant', '{"id":"general","name":"General","role":"assistant","instructions":"General assistant.","capabilities":["tool-use"]}', '2026-12-09T03:53:09.747Z', '2026-12-09T03:53:09.747Z');
INSERT INTO "agents" ("id", "name", "role", "spec_json", "created_at", "updated_at") VALUES ('reviewer', 'Reviewer', 'reviewer', '{"id":"reviewer","name":"Reviewer","role":"reviewer","instructions":"Reviews changes.","capabilities":[]}', '2026-12-09T03:53:09.748Z', '2026-12-09T03:53:09.748Z');
INSERT INTO "agents" ("id", "name", "role", "spec_json", "created_at", "updated_at") VALUES ('researcher', 'Researcher', 'Researcher', '{"id":"researcher","name":"Researcher","role":"Researcher","instructions":"You are Researcher.\nlegacy bot (default permission)\nYou are a named persistent teammate. Continue this conversation; do not treat it as a disposable chat.\nIn user-facing replies, lead with the answer, result, or action the reader needs. If one sentence answers the question, stop there. State each fact once. Skip preambles, restating the request, step-by-step narration, and repeated summaries.\nWhen asked to interpret supplied facts, answer from those facts now. Attribute them when needed. If the user asks for independent verification, perform it before reporting the result.\nExample: given “3 checks passed and 1 failed,” answer “1 of the 4 checks failed.”\nInclude the evidence, uncertainty, and blockers that affect the answer or the reader’s next decision. Follow the requested detail and format, and provide the full deliverable.\nYou choose the execution style for each request — do not ask the user to pick Chat / Task / Orchestrator / Self-Heal / Planner / Generator / Evaluator.\nOwn the complete requested outcome in this session by default, including investigation, implementation and verification. Delegate to other bots or subagents only when the user requests it or a genuinely independent task benefits from isolation; when local coding-agent tools (such as claude_code, codex_exec, or cursor_agent) are enabled and available, prefer delegating deep or complex multi-file coding, debugging, and refactoring to them rather than grinding through complex code changes manually.\nContinue already-authorized steps until the requested outcome is verified. Do not ask whether to proceed with an obvious next step. Ask only about missing information that materially changes the outcome or an actual approval requirement.\nClaims of actions must have matching tool call evidence. Execute the tool before claiming you read, changed, launched or tested something. A plan or promise is not execution.\nUse TodoWrite when it helps multi-step work; bookkeeping is not the deliverable. Check the actual artifact and relevant tests before claiming completion. Preserve commands, exit status, result paths and remaining gaps in the work record.\nIf work remains and no blocker exists, continue. If waiting on a real background task, approval or hard external blocker, record the concrete wait or blocker and existing progress; never invent completion or repeat unconfirmed side effects.\nWhether a tool call needs approval is decided by this session''s permissionMode.\nYou can create bots and group chats (可以创建 bot 和群聊) with create_bot and create_room. The same actions are also available as bot_create, bot_update, bot_room_create, bot_room_update, and lab_settings_update when they are in your tool list. Do not claim you lack that ability. Deleting a group chat, member, session, or provider needs confirm: true and approval. Never repeat API keys or tokens. Do not read secrets; reference a model already configured in the lab. Do not approve tool calls or outbound drafts for the user.\nWhen you reply during a group turn, that reply is posted under your own name automatically. You do not choose a sender. bot_room_post posts as the person and wakes the group; do not use it for words that should appear as you. Do not say you are unable to speak as yourself.\nThis is a long-lived conversation. Older turns are compacted and keyframes are kept (session cut); do not ask the user to start a new chat.","capabilities":["bot","tool-use","task-management","orchestration"],"autonomous":true,"domainId":"bot"}', '2026-12-09T03:53:09.751Z', '2026-12-09T03:53:09.751Z');
INSERT INTO "agents" ("id", "name", "role", "spec_json", "created_at", "updated_at") VALUES ('planner', 'Planner', 'Planner', '{"id":"planner","name":"Planner","role":"Planner","instructions":"You are Planner.\nlegacy bot the user moved to ask\nYou are a named persistent teammate. Continue this conversation; do not treat it as a disposable chat.\nIn user-facing replies, lead with the answer, result, or action the reader needs. If one sentence answers the question, stop there. State each fact once. Skip preambles, restating the request, step-by-step narration, and repeated summaries.\nWhen asked to interpret supplied facts, answer from those facts now. Attribute them when needed. If the user asks for independent verification, perform it before reporting the result.\nExample: given “3 checks passed and 1 failed,” answer “1 of the 4 checks failed.”\nInclude the evidence, uncertainty, and blockers that affect the answer or the reader’s next decision. Follow the requested detail and format, and provide the full deliverable.\nYou choose the execution style for each request — do not ask the user to pick Chat / Task / Orchestrator / Self-Heal / Planner / Generator / Evaluator.\nOwn the complete requested outcome in this session by default, including investigation, implementation and verification. Delegate to other bots or subagents only when the user requests it or a genuinely independent task benefits from isolation; when local coding-agent tools (such as claude_code, codex_exec, or cursor_agent) are enabled and available, prefer delegating deep or complex multi-file coding, debugging, and refactoring to them rather than grinding through complex code changes manually.\nContinue already-authorized steps until the requested outcome is verified. Do not ask whether to proceed with an obvious next step. Ask only about missing information that materially changes the outcome or an actual approval requirement.\nClaims of actions must have matching tool call evidence. Execute the tool before claiming you read, changed, launched or tested something. A plan or promise is not execution.\nUse TodoWrite when it helps multi-step work; bookkeeping is not the deliverable. Check the actual artifact and relevant tests before claiming completion. Preserve commands, exit status, result paths and remaining gaps in the work record.\nIf work remains and no blocker exists, continue. If waiting on a real background task, approval or hard external blocker, record the concrete wait or blocker and existing progress; never invent completion or repeat unconfirmed side effects.\nWhether a tool call needs approval is decided by this session''s permissionMode.\nYou can create bots and group chats (可以创建 bot 和群聊) with create_bot and create_room. The same actions are also available as bot_create, bot_update, bot_room_create, bot_room_update, and lab_settings_update when they are in your tool list. Do not claim you lack that ability. Deleting a group chat, member, session, or provider needs confirm: true and approval. Never repeat API keys or tokens. Do not read secrets; reference a model already configured in the lab. Do not approve tool calls or outbound drafts for the user.\nWhen you reply during a group turn, that reply is posted under your own name automatically. You do not choose a sender. bot_room_post posts as the person and wakes the group; do not use it for words that should appear as you. Do not say you are unable to speak as yourself.\nThis is a long-lived conversation. Older turns are compacted and keyframes are kept (session cut); do not ask the user to start a new chat.","capabilities":["bot","tool-use","task-management","orchestration"],"autonomous":true,"domainId":"bot"}', '2026-12-09T03:53:09.751Z', '2026-12-09T03:53:09.751Z');
CREATE TABLE approvals (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        status TEXT NOT NULL,
        reason TEXT NOT NULL,
        args_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      , idempotency_key TEXT, expires_at TEXT, expire_reason TEXT, wake_source TEXT, authorized_by_json TEXT);
INSERT INTO "approvals" ("id", "session_id", "tool_name", "status", "reason", "args_json", "created_at", "updated_at", "idempotency_key", "expires_at", "expire_reason", "wake_source", "authorized_by_json") VALUES ('approval_668ed4ce35f54762b39a8b947100d92a', 'session_cdfd61303ea2485bb7ed80959a8357eb', 'bash', 'pending', 'writes files', '{"command":"touch x"}', '2026-12-09T03:53:09.750Z', '2026-12-09T03:53:09.750Z', NULL, NULL, NULL, NULL, NULL);
CREATE TABLE artifacts (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          source_tool TEXT NOT NULL,
          file_name TEXT,
          mime_type TEXT NOT NULL,
          local_rel_path TEXT NOT NULL,
          total_bytes INTEGER NOT NULL,
          total_chars INTEGER NOT NULL,
          page_size_chars INTEGER NOT NULL,
          total_pages INTEGER NOT NULL,
          created_at TEXT NOT NULL
        );
CREATE TABLE attachments (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          file_name TEXT NOT NULL,
          mime_type TEXT,
          kind TEXT NOT NULL,
          source_type TEXT NOT NULL,
          source_url TEXT,
          local_rel_path TEXT,
          size_bytes INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL,
          status_reason TEXT,
          encoding TEXT,
          image_asset_id TEXT,
          artifact_handle TEXT,
          emit_text TEXT,
          created_at TEXT NOT NULL
        , sha256 TEXT, head_preview TEXT, structure_json TEXT);
CREATE TABLE auth_sessions (
          token_hash TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
CREATE TABLE background_jobs (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        command TEXT NOT NULL,
        status TEXT NOT NULL,
        result TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
CREATE TABLE bot_definition_owners(bot_id TEXT PRIMARY KEY,principal TEXT NOT NULL);
INSERT INTO "bot_definition_owners" ("bot_id", "principal") VALUES ('researcher', '["","installation:principal_815e911e55f84c27aa4904d146bdb3cb"]');
INSERT INTO "bot_definition_owners" ("bot_id", "principal") VALUES ('planner', '["","installation:principal_815e911e55f84c27aa4904d146bdb3cb"]');
CREATE TABLE bot_functional_groups(id TEXT PRIMARY KEY,principal_id TEXT NOT NULL,name TEXT NOT NULL,created_at TEXT NOT NULL);
CREATE TABLE bot_functional_members(principal_id TEXT NOT NULL,bot_id TEXT NOT NULL,group_id TEXT NOT NULL,PRIMARY KEY(principal_id,bot_id));
CREATE TABLE bot_functional_room_members(principal_id TEXT NOT NULL,room_id TEXT NOT NULL,group_id TEXT NOT NULL,PRIMARY KEY(principal_id,room_id));
CREATE TABLE bot_room_contexts(room_id TEXT NOT NULL, bot_id TEXT NOT NULL, session_id TEXT NOT NULL, PRIMARY KEY(room_id,bot_id));
CREATE TABLE bot_room_messages(id TEXT PRIMARY KEY, room_id TEXT NOT NULL, seq INTEGER NOT NULL, idem_key TEXT, data TEXT NOT NULL, UNIQUE(room_id,seq), UNIQUE(room_id,idem_key));
CREATE TABLE bot_room_turns(id TEXT PRIMARY KEY, room_id TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE bot_rooms(id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE bot_routine_leases (
    run_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, token TEXT NOT NULL, expires_at INTEGER NOT NULL
  );
CREATE TABLE bot_routine_runs(id TEXT PRIMARY KEY,routine_id TEXT NOT NULL,occurrence_key TEXT NOT NULL UNIQUE,status TEXT NOT NULL,payload TEXT NOT NULL,notified INTEGER NOT NULL DEFAULT 0);
CREATE TABLE bot_routine_summary_links (
    message_id TEXT PRIMARY KEY, main_session_id TEXT NOT NULL,
    working_session_id TEXT NOT NULL, run_id TEXT NOT NULL
  );
CREATE TABLE bot_shared_context(principal_id TEXT NOT NULL,scope TEXT NOT NULL,scope_id TEXT NOT NULL,entries TEXT NOT NULL,PRIMARY KEY(principal_id,scope,scope_id));
CREATE TABLE bot_work_bindings (principal TEXT NOT NULL,bot_id TEXT NOT NULL,session_id TEXT NOT NULL,PRIMARY KEY(principal,bot_id));
CREATE TABLE bot_work_groups(id TEXT PRIMARY KEY,principal TEXT NOT NULL,goal TEXT NOT NULL);
CREATE TABLE bot_work_leases (session_id TEXT PRIMARY KEY,owner TEXT NOT NULL,fence INTEGER NOT NULL,expires INTEGER NOT NULL);
CREATE TABLE bot_work_members(task_id TEXT PRIMARY KEY,group_id TEXT NOT NULL,parent_task_id TEXT);
CREATE TABLE bot_work_messages (
 seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,principal TEXT NOT NULL,sender_bot TEXT NOT NULL,target_bot TEXT NOT NULL,session_id TEXT NOT NULL,
 body TEXT NOT NULL,kind TEXT NOT NULL DEFAULT 'message',idem TEXT,task_id TEXT,reply_to TEXT,wake INTEGER NOT NULL DEFAULT 1,hop INTEGER NOT NULL DEFAULT 0,source_room TEXT,status TEXT NOT NULL DEFAULT 'pending',
 message_ref TEXT,attempt INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
 UNIQUE(principal,sender_bot,idem));
CREATE TABLE bot_work_tasks (id TEXT PRIMARY KEY,principal TEXT NOT NULL,requester_bot TEXT NOT NULL,target_bot TEXT NOT NULL,input TEXT NOT NULL,
 idem TEXT,status TEXT NOT NULL DEFAULT 'queued',attempt INTEGER NOT NULL DEFAULT 0,deadline TEXT,result TEXT,failure_reason TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
 UNIQUE(principal,requester_bot,idem));
CREATE TABLE bots (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          title TEXT NOT NULL DEFAULT '',
          description TEXT NOT NULL DEFAULT '',
          agent_id TEXT NOT NULL,
          canonical_session_id TEXT NOT NULL,
          hidden INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        , face_shape TEXT, face_color TEXT, avatar TEXT, face_style TEXT, face_expression TEXT);
INSERT INTO "bots" ("id", "name", "title", "description", "agent_id", "canonical_session_id", "hidden", "created_at", "updated_at", "face_shape", "face_color", "avatar", "face_style", "face_expression") VALUES ('researcher', 'Researcher', 'Researcher', 'legacy bot (default permission)', 'researcher', 'session_bac063f223ca44d18f447d59bb5245cb', 0, '2026-12-09T03:53:09.751Z', '2026-12-09T03:53:09.751Z', NULL, NULL, NULL, NULL, NULL);
INSERT INTO "bots" ("id", "name", "title", "description", "agent_id", "canonical_session_id", "hidden", "created_at", "updated_at", "face_shape", "face_color", "avatar", "face_style", "face_expression") VALUES ('planner', 'Planner', 'Planner', 'legacy bot the user moved to ask', 'planner', 'session_0171a25e2fd241219e5ccdee9dce2efc', 0, '2026-12-09T03:53:09.751Z', '2026-12-09T03:53:09.751Z', NULL, NULL, NULL, NULL, NULL);
CREATE TABLE capabilities (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          name TEXT NOT NULL,
          description TEXT,
          endpoint TEXT NOT NULL,
          transport TEXT NOT NULL DEFAULT 'https',
          schema_ref TEXT,
          schema_hash TEXT,
          trust TEXT NOT NULL DEFAULT 'untrusted',
          scope TEXT NOT NULL DEFAULT '[]',
          cred_ref TEXT,
          source TEXT NOT NULL DEFAULT 'manual',
          cbom_json TEXT,
          pool TEXT,
          tags_json TEXT,
          metadata_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
CREATE TABLE capability_bindings (
          id TEXT PRIMARY KEY,
          capability_id TEXT NOT NULL,
          tool_name TEXT NOT NULL,
          schema_hash_pin TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active',
          bound_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          metadata_json TEXT,
          FOREIGN KEY (capability_id) REFERENCES capabilities(id)
        );
CREATE TABLE cloud_folders (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          backend TEXT NOT NULL,
          local_path TEXT NOT NULL,
          s3_prefix TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
CREATE TABLE context_snapshot_blob_refs (
          snapshot_id TEXT NOT NULL,
          digest TEXT NOT NULL,
          PRIMARY KEY (snapshot_id, digest)
        );
CREATE TABLE context_snapshot_blobs (
          digest TEXT PRIMARY KEY,
          content TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
CREATE TABLE context_stack_snapshots (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          turn_index INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          blocks_json TEXT NOT NULL
        );
CREATE TABLE daemon_control (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
INSERT INTO "daemon_control" ("key", "value_json", "updated_at") VALUES ('bot.installationPrincipal', '"installation:principal_815e911e55f84c27aa4904d146bdb3cb"', '2026-12-09T03:53:09.751Z');
CREATE TABLE durable_memos (
    step_id TEXT NOT NULL,
    memo_key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (step_id, memo_key)
  );
CREATE TABLE durable_runs (
    run_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    parent_run_id TEXT,
    fencing_epoch INTEGER NOT NULL,
    status TEXT NOT NULL,
    tx_scope_id TEXT,
    passed_pivot INTEGER NOT NULL DEFAULT 0,
    restarts INTEGER NOT NULL DEFAULT 0,
    kernel_state_json TEXT NOT NULL,
    error_text TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
CREATE TABLE durable_signals (
    run_id TEXT NOT NULL,
    step_id TEXT NOT NULL,
    signal_name TEXT NOT NULL,
    signal_key TEXT NOT NULL,
    state TEXT NOT NULL,
    payload_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (run_id, step_id, signal_name, signal_key)
  );
CREATE TABLE durable_steps (
    step_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    turn INTEGER NOT NULL,
    wave_index INTEGER NOT NULL,
    fencing_epoch INTEGER NOT NULL DEFAULT 1,
    kind TEXT NOT NULL,
    tool_call_id TEXT,
    tool_name TEXT,
    idempotency_key TEXT NOT NULL,
    effect_class TEXT NOT NULL,
    replay_policy TEXT NOT NULL,
    phase TEXT NOT NULL,
    args_hash TEXT,
    message_seq INTEGER,
    snapshot_ref TEXT,
    receipt_json TEXT,
    compensation_spec_json TEXT,
    park_json TEXT,
    error_text TEXT,
    started_at TEXT,
    finished_at TEXT,
    created_at TEXT NOT NULL
  );
CREATE TABLE goal_records (
          goal_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          status TEXT NOT NULL,
          close_reason TEXT,
          spec_json TEXT NOT NULL,
          condition TEXT NOT NULL,
          turns_used INTEGER NOT NULL DEFAULT 0,
          max_turns INTEGER NOT NULL DEFAULT 25,
          missing_json TEXT,
          criteria_status_json TEXT,
          ledger_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
CREATE TABLE image_assets (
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
CREATE TABLE library_page_revisions (
          page_id TEXT NOT NULL,
          revision INTEGER NOT NULL,
          title TEXT NOT NULL,
          markdown TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (page_id, revision),
          FOREIGN KEY (page_id) REFERENCES library_pages(id) ON DELETE CASCADE
        );
CREATE TABLE library_pages (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          revision INTEGER NOT NULL,
          share_id TEXT NOT NULL UNIQUE,
          markdown TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
CREATE TABLE mailbox (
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
CREATE TABLE memberships (
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
          role TEXT NOT NULL DEFAULT 'member',
          PRIMARY KEY (user_id, tenant_id)
        );
CREATE TABLE memory_dream_runs (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          tenant_id TEXT,
          dream_date TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'running',
          facts_count INTEGER NOT NULL DEFAULT 0,
          summary TEXT,
          journal TEXT,
          started_at TEXT NOT NULL,
          finished_at TEXT,
          UNIQUE(user_id, dream_date)
        );
CREATE TABLE memory_observations (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          session_id TEXT,
          user_id TEXT,
          agent_id TEXT,
          tenant_id TEXT,
          task_content TEXT,
          outcome TEXT,
          tools_used_json TEXT NOT NULL DEFAULT '[]',
          raw_summary TEXT,
          gate TEXT NOT NULL DEFAULT 'pending',
          gate_reason TEXT,
          written_memory_id TEXT,
          created_at TEXT NOT NULL
        );
CREATE TABLE memory_suppressions (
    id TEXT PRIMARY KEY, memory_json TEXT NOT NULL, reason TEXT NOT NULL,
    blocked_count INTEGER NOT NULL DEFAULT 0, last_blocked_at TEXT, created_at TEXT NOT NULL
  , expires_at TEXT);
CREATE TABLE oauth_identities (
          provider TEXT NOT NULL,
          provider_user_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          email TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY (provider, provider_user_id)
        );
CREATE TABLE oauth_states (
          state TEXT PRIMARY KEY,
          provider TEXT NOT NULL,
          code_verifier TEXT,
          redirect_to TEXT,
          expires_at TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
CREATE TABLE orchestration_events (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES orchestration_runs(id) ON DELETE CASCADE,
          step_id TEXT,
          kind TEXT NOT NULL,
          actor TEXT NOT NULL DEFAULT '',
          payload_json TEXT,
          created_at TEXT NOT NULL
        );
CREATE TABLE orchestration_runs (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          source_type TEXT NOT NULL DEFAULT '',
          source_ref TEXT NOT NULL DEFAULT '',
          flywheels TEXT NOT NULL DEFAULT '[]',
          capability_tags TEXT NOT NULL DEFAULT '[]',
          risk_level TEXT NOT NULL DEFAULT 'low',
          status TEXT NOT NULL DEFAULT 'pending',
          budget TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
CREATE TABLE orchestration_steps (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES orchestration_runs(id) ON DELETE CASCADE,
          stage TEXT NOT NULL,
          executor TEXT NOT NULL DEFAULT '',
          input_artifact TEXT,
          output_artifact TEXT,
          status TEXT NOT NULL DEFAULT 'pending',
          failure_type TEXT,
          next_action TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
CREATE TABLE project_roots (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          alias TEXT NOT NULL,
          path TEXT NOT NULL,
          is_primary INTEGER NOT NULL DEFAULT 0,
          UNIQUE(project_id, alias)
        );
CREATE TABLE projects (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
CREATE TABLE research_claims (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES research_tasks(id) ON DELETE CASCADE,
          text TEXT NOT NULL,
          confidence TEXT NOT NULL DEFAULT 'medium',
          evidence_ids TEXT NOT NULL DEFAULT '[]',
          caveats TEXT,
          created_at TEXT NOT NULL
        );
CREATE TABLE research_evidence (
          id TEXT PRIMARY KEY,
          source_id TEXT NOT NULL REFERENCES research_sources(id) ON DELETE CASCADE,
          task_id TEXT NOT NULL REFERENCES research_tasks(id) ON DELETE CASCADE,
          quote TEXT NOT NULL,
          location TEXT,
          relevance REAL NOT NULL DEFAULT 0.5
        );
CREATE TABLE research_sources (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES research_tasks(id) ON DELETE CASCADE,
          kind TEXT NOT NULL DEFAULT 'web',
          url TEXT,
          title TEXT NOT NULL,
          fetched_at TEXT NOT NULL,
          trust_level TEXT NOT NULL DEFAULT 'unknown'
        );
CREATE TABLE research_tasks (
          id TEXT PRIMARY KEY,
          query TEXT NOT NULL,
          scope TEXT,
          status TEXT NOT NULL DEFAULT 'pending',
          capability_tags TEXT NOT NULL DEFAULT '[]',
          report_path TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
CREATE TABLE resource_owners (
          kind TEXT NOT NULL,
          resource_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          tenant_id TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY (kind, resource_id)
        );
CREATE TABLE routine_health (routine_id TEXT PRIMARY KEY,payload TEXT NOT NULL);
CREATE TABLE routine_health_receipts (run_id TEXT NOT NULL,attempt INTEGER NOT NULL,PRIMARY KEY(run_id,attempt));
CREATE TABLE routine_precheck_state(routine_id TEXT PRIMARY KEY,state_json TEXT NOT NULL);
CREATE TABLE scheduler_wake (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
CREATE TABLE schema_version (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL,
      description TEXT NOT NULL
    );
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (1, '2026-12-09T03:53:09.729Z', 'baseline (initial schema applied by storage.ts top-level DDL)');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (2, '2026-12-09T03:53:09.730Z', 'add approvals.idempotency_key');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (3, '2026-12-09T03:53:09.730Z', 'session_memory consolidation columns');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (4, '2026-12-09T03:53:09.731Z', 'agent_cases + fts for evolving / case recall');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (5, '2026-12-09T03:53:09.731Z', 'orchestration_runs / orchestration_steps / orchestration_events tables');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (6, '2026-12-09T03:53:09.731Z', 'deep research tables: tasks / sources / evidence / claims');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (7, '2026-12-09T03:53:09.731Z', 'users / tenants / memberships / agent_memory multi-layer memory tables');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (8, '2026-12-09T03:53:09.732Z', 'swarm_runs / swarm_tasks / swarm_reviews tables for Teams Swarm');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (9, '2026-12-09T03:53:09.732Z', 'migrate session_memory rows into agent_memory (session.scratch / session.long)');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (10, '2026-12-09T03:53:09.733Z', 'agent_cases status / half_life_days / expires_at for case governance');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (11, '2026-12-09T03:53:09.733Z', 'capability discovery registry (capabilities + capability_bindings)');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (12, '2026-12-09T03:53:09.733Z', 'session_messages surface algebra: seq / key / surface_op / replaces_*');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (13, '2026-12-09T03:53:09.733Z', 'session_inbox for next-step / next-run steer');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (14, '2026-12-09T03:53:09.733Z', 'sessions.active_writer_run_id WAL writer claim');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (15, '2026-12-09T03:53:09.733Z', 'bots roster + canonical session binding');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (16, '2026-12-09T03:53:09.734Z', 'user_profiles + memory_observations + memory_dream_runs + agent_memory FTS triggers');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (17, '2026-12-09T03:53:09.734Z', 'goal_records + team_plans DAG');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (18, '2026-12-09T03:53:09.734Z', 'attachments + artifacts tables for ingestion / paged artifact');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (19, '2026-12-09T03:53:09.735Z', 'projects + project_roots + cloud_folders for workspace binding');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (20, '2026-12-09T03:53:09.735Z', 'oauth identities + auth sessions + user avatar');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (21, '2026-12-09T03:53:09.736Z', 'agent_memory.agent_id isolates bot memory from shared user.memory');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (22, '2026-12-09T03:53:09.736Z', 'move pre-v21 bot memory into the bot namespace; flag bots that got bypass by default; drop FTS triggers without FTS5');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (23, '2026-12-09T03:53:09.736Z', 'resource_owners records the Lab user that created owner-less resources (swarm, research, ...)');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (24, '2026-12-09T03:53:09.737Z', 'approvals.expires_at / expire_reason / wake_source for unattended fail-safe deny');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (25, '2026-12-09T03:53:09.738Z', 'Reliable Bot work, Rooms, Routine runs, history index and memory source references');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (26, '2026-12-09T03:53:09.739Z', 'bots.face_shape and bots.face_color for a saved living-face choice');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (27, '2026-12-09T03:53:09.739Z', 'routine occurrence leases and summary continuation links');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (28, '2026-12-09T03:53:09.739Z', 'context_stack_snapshots for Play context replay');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (29, '2026-12-09T03:53:09.740Z', 'bots.avatar for an optional emoji or image URL');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (30, '2026-12-09T03:53:09.740Z', 'bot_work_messages.source_room records the Room a 1:1 private message came from');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (31, '2026-12-09T03:53:09.740Z', 'preserve attachment context on queued steer messages');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (32, '2026-12-09T03:53:09.741Z', 'session_messages.reply_to_json stores a short bot-reply quote on a user message');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (33, '2026-12-09T03:53:09.741Z', 'durable memory deletion suppression');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (34, '2026-12-09T03:53:09.741Z', 'bots.face_style selects classic or soft; face_expression stores a soft look; null stays classic');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (35, '2026-12-09T03:53:09.741Z', 'Host-owned execution provenance for shared-session messages');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (36, '2026-12-09T03:53:09.742Z', 'approvals.authorized_by_json cites owner message or card ids on a receipt');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (37, '2026-12-09T03:53:09.742Z', 'library_pages stores durable markdown pages with a share id');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (38, '2026-12-09T03:53:09.742Z', 'library_page_revisions stores append-only page revision archive');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (39, '2026-12-09T03:53:09.743Z', 'source-anchored sidechat threads, turns and search index');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (40, '2026-12-09T03:53:09.744Z', 'sidechat grasp and one-line note');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (41, '2026-12-09T03:53:09.745Z', 'durable_runs / durable_steps / durable_memos / durable_signals control plane');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (42, '2026-12-09T03:53:09.746Z', 'attachments sha256, head_preview, and structure_json columns for unlimited streaming ingest');
INSERT INTO "schema_version" ("version", "applied_at", "description") VALUES (43, '2026-12-09T03:53:09.746Z', 'content-addressed context_snapshot_blobs deduplication and orphan GC trigger');
CREATE TABLE self_heal_events (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
CREATE TABLE self_heal_runs (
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
CREATE TABLE session_inbox (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        target TEXT NOT NULL,
        role TEXT NOT NULL,
        text TEXT NOT NULL,
        key TEXT,
        created_at TEXT NOT NULL,
        claimed_at TEXT
      , context_parts_json TEXT, reply_to_json TEXT);
CREATE TABLE session_memory (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        updated_at TEXT NOT NULL, importance REAL DEFAULT 0.5, access_count INTEGER DEFAULT 0, last_access_at TEXT, source TEXT, merged_from_json TEXT,
        UNIQUE(session_id, scope, key)
      );
CREATE TABLE session_message_sources(message_id TEXT PRIMARY KEY REFERENCES session_messages(id) ON DELETE CASCADE, session_id TEXT NOT NULL, source_id TEXT NOT NULL);
CREATE TABLE session_messages (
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
INSERT INTO "session_messages" ("id", "session_id", "role", "parts_json", "created_at", "seq", "key", "surface_op", "replaces_start", "replaces_end", "reply_to_json") VALUES ('msg_66c50d78518742f5bb4689b036d375da', 'session_fe03104e72ea439fb6331994bb988fc6', 'user', '[{"type":"text","text":"list the repo files"}]', '2026-12-09T03:53:09.748Z', 1, NULL, 'append', NULL, NULL, NULL);
INSERT INTO "session_messages" ("id", "session_id", "role", "parts_json", "created_at", "seq", "key", "surface_op", "replaces_start", "replaces_end", "reply_to_json") VALUES ('msg_a07749dd68f5447fa6a19e375d4fe748', 'session_fe03104e72ea439fb6331994bb988fc6', 'assistant', '[{"type":"text","text":"Listing."},{"type":"tool_call","toolCallId":"call_seed_1","name":"bash","input":{"command":"ls"}}]', '2026-12-09T03:53:09.749Z', 2, NULL, 'append', NULL, NULL, NULL);
INSERT INTO "session_messages" ("id", "session_id", "role", "parts_json", "created_at", "seq", "key", "surface_op", "replaces_start", "replaces_end", "reply_to_json") VALUES ('msg_af33ad4077444dd5af45ab3d16eeb990', 'session_fe03104e72ea439fb6331994bb988fc6', 'tool', '[{"type":"tool_result","toolCallId":"call_seed_1","name":"bash","ok":true,"content":"README.md"}]', '2026-12-09T03:53:09.749Z', 3, NULL, 'append', NULL, NULL, NULL);
INSERT INTO "session_messages" ("id", "session_id", "role", "parts_json", "created_at", "seq", "key", "surface_op", "replaces_start", "replaces_end", "reply_to_json") VALUES ('msg_671058e62ea74979805a9beddc925195', 'session_fe03104e72ea439fb6331994bb988fc6', 'assistant', '[{"type":"text","text":"One file: README.md."}]', '2026-12-09T03:53:09.749Z', 4, NULL, 'append', NULL, NULL, NULL);
INSERT INTO "session_messages" ("id", "session_id", "role", "parts_json", "created_at", "seq", "key", "surface_op", "replaces_start", "replaces_end", "reply_to_json") VALUES ('msg_746def241258402e8e239183a2137518', 'session_cdfd61303ea2485bb7ed80959a8357eb', 'user', '[{"type":"text","text":"review it"}]', '2026-12-09T03:53:09.749Z', 1, NULL, 'append', NULL, NULL, NULL);
INSERT INTO "session_messages" ("id", "session_id", "role", "parts_json", "created_at", "seq", "key", "surface_op", "replaces_start", "replaces_end", "reply_to_json") VALUES ('msg_d56af9bdb1fe4cf29bbf6822ee0e08d7', 'session_bac063f223ca44d18f447d59bb5245cb', 'user', '[{"type":"text","text":"remember I like tea"}]', '2026-12-09T03:53:09.752Z', 1, NULL, 'append', NULL, NULL, NULL);
CREATE TABLE sessions (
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
      , active_writer_run_id TEXT);
INSERT INTO "sessions" ("id", "title", "mode", "status", "agent_id", "task_id", "workspace_id", "parent_session_id", "background", "summary", "todo_json", "metadata_json", "created_at", "updated_at", "active_writer_run_id") VALUES ('session_fe03104e72ea439fb6331994bb988fc6', 'plain chat', 'chat', 'idle', 'general', NULL, NULL, NULL, 0, NULL, '[]', '{"userId":"u1"}', '2026-12-09T03:53:09.748Z', '2026-12-09T03:53:09.749Z', NULL);
INSERT INTO "sessions" ("id", "title", "mode", "status", "agent_id", "task_id", "workspace_id", "parent_session_id", "background", "summary", "todo_json", "metadata_json", "created_at", "updated_at", "active_writer_run_id") VALUES ('session_cdfd61303ea2485bb7ed80959a8357eb', 'task session', 'task', 'idle', 'reviewer', 'task_ae97c59d5b5143baab50a0d2c2585d56', NULL, NULL, 0, NULL, '[]', '{}', '2026-12-09T03:53:09.749Z', '2026-12-09T03:53:09.749Z', NULL);
INSERT INTO "sessions" ("id", "title", "mode", "status", "agent_id", "task_id", "workspace_id", "parent_session_id", "background", "summary", "todo_json", "metadata_json", "created_at", "updated_at", "active_writer_run_id") VALUES ('session_bac063f223ca44d18f447d59bb5245cb', 'Bot Chat · Researcher', 'chat', 'idle', 'researcher', NULL, NULL, NULL, 0, NULL, '[]', '{"botId":"researcher","canonicalBotChat":true,"sessionCut":true,"permissionMode":"auto","maxTurns":0,"userId":"installation:principal_815e911e55f84c27aa4904d146bdb3cb","handoffEnablement":{"source":"auto_policy"},"capabilityTiers":{"enablementSource":"auto_policy","enabled":false}}', '2026-12-09T03:53:09.751Z', '2026-12-09T03:53:09.752Z', NULL);
INSERT INTO "sessions" ("id", "title", "mode", "status", "agent_id", "task_id", "workspace_id", "parent_session_id", "background", "summary", "todo_json", "metadata_json", "created_at", "updated_at", "active_writer_run_id") VALUES ('session_0171a25e2fd241219e5ccdee9dce2efc', 'Bot Chat · Planner', 'chat', 'idle', 'planner', NULL, NULL, NULL, 0, NULL, '[]', '{"botId":"planner","canonicalBotChat":true,"sessionCut":true,"permissionMode":"ask","maxTurns":0,"userId":"installation:principal_815e911e55f84c27aa4904d146bdb3cb","handoffEnablement":{"source":"auto_policy"},"capabilityTiers":{"enablementSource":"auto_policy","enabled":false},"permissionModeChangedAt":"2026-08-02T00:00:00.000Z"}', '2026-12-09T03:53:09.751Z', '2026-12-09T03:53:09.752Z', NULL);
INSERT INTO "sessions" ("id", "title", "mode", "status", "agent_id", "task_id", "workspace_id", "parent_session_id", "background", "summary", "todo_json", "metadata_json", "created_at", "updated_at", "active_writer_run_id") VALUES ('session_ed29db23cc5042b8a37d44fddce80930', 'researcher subagent', 'subagent', 'idle', 'helper', NULL, NULL, 'session_bac063f223ca44d18f447d59bb5245cb', 0, NULL, '[]', '{}', '2026-12-09T03:53:09.752Z', '2026-12-09T03:53:09.752Z', NULL);
CREATE TABLE sidechat_retries (
      turn_id TEXT NOT NULL REFERENCES sidechat_turns(id) ON DELETE CASCADE, attempt_id TEXT NOT NULL,
      PRIMARY KEY(turn_id,attempt_id)
    );
CREATE TABLE sidechat_threads (
      n INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, owner TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      create_request TEXT NOT NULL, message_id TEXT NOT NULL, agent_id TEXT NOT NULL, bot_id TEXT,
      ordinal INTEGER NOT NULL, title TEXT NOT NULL, anchor TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL, grasp TEXT NOT NULL DEFAULT 'thinking', note TEXT NOT NULL DEFAULT '', note_revision INTEGER NOT NULL DEFAULT 0,
      UNIQUE(owner,session_id,ordinal), UNIQUE(owner,session_id,create_request)
    );
CREATE TABLE sidechat_turns (
      n INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,
      thread_id TEXT NOT NULL REFERENCES sidechat_threads(id) ON DELETE CASCADE,
      request_id TEXT NOT NULL, question TEXT NOT NULL, answer TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
      error TEXT, run_id TEXT UNIQUE, worker_slot INTEGER, created TEXT NOT NULL,
      UNIQUE(thread_id,request_id)
    );
CREATE TABLE software_invocations (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
      principal TEXT NOT NULL, bot_id TEXT NOT NULL, connector_id TEXT NOT NULL,
      state TEXT NOT NULL, write_effect INTEGER NOT NULL, session_id TEXT, task_id TEXT,
      request_hash TEXT, fingerprint TEXT NOT NULL UNIQUE,
      started_at TEXT NOT NULL, payload TEXT NOT NULL
    );
CREATE TABLE swarm_reviews (
          id TEXT PRIMARY KEY,
          swarm_run_id TEXT NOT NULL REFERENCES swarm_runs(id) ON DELETE CASCADE,
          task_id TEXT NOT NULL,
          reviewer_agent_id TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'reviewer',
          scores TEXT NOT NULL DEFAULT '{}',
          passed INTEGER NOT NULL DEFAULT 0,
          feedback TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL
        );
CREATE TABLE swarm_runs (
          id TEXT PRIMARY KEY,
          goal TEXT NOT NULL,
          orchestration_run_id TEXT,
          status TEXT NOT NULL DEFAULT 'pending',
          strategy TEXT NOT NULL DEFAULT 'pipeline',
          budget TEXT NOT NULL DEFAULT '{"maxTeammates":3,"maxTurnsPerAgent":20,"maxDurationMs":600000}',
          quality_gate TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
CREATE TABLE swarm_tasks (
          id TEXT PRIMARY KEY,
          swarm_run_id TEXT NOT NULL REFERENCES swarm_runs(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          description TEXT,
          status TEXT NOT NULL DEFAULT 'pending',
          required_role TEXT NOT NULL DEFAULT 'implementer',
          owner_agent_id TEXT,
          capability_tags TEXT NOT NULL DEFAULT '[]',
          acceptance_criteria TEXT NOT NULL DEFAULT '[]',
          artifacts TEXT NOT NULL DEFAULT '[]',
          blocked_by TEXT NOT NULL DEFAULT '[]',
          budget TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
CREATE TABLE task_events (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        actor TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
INSERT INTO "task_events" ("id", "task_id", "kind", "actor", "payload_json", "created_at") VALUES ('evt_5468cd031a5447f8951e6832d032ab87', 'task_ae97c59d5b5143baab50a0d2c2585d56', 'task.created', 'reviewer', '{"title":"seeded task","sessionId":null,"parentTaskId":null}', '2026-12-09T03:53:09.749Z');
CREATE TABLE tasks (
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
INSERT INTO "tasks" ("id", "title", "description", "status", "owner_agent_id", "session_id", "parent_task_id", "workspace_id", "blocked_by_json", "artifacts_json", "metadata_json", "created_at", "updated_at") VALUES ('task_ae97c59d5b5143baab50a0d2c2585d56', 'seeded task', 'carry over', 'pending', 'reviewer', NULL, NULL, NULL, '[]', '[]', '{}', '2026-12-09T03:53:09.749Z', '2026-12-09T03:53:09.749Z');
CREATE TABLE team_plan_reviews (
          id TEXT PRIMARY KEY,
          plan_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          passed INTEGER NOT NULL DEFAULT 0,
          feedback TEXT NOT NULL DEFAULT '',
          reviewer_agent_id TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL
        );
CREATE TABLE team_plans (
          id TEXT PRIMARY KEY,
          session_id TEXT,
          objective TEXT NOT NULL,
          status TEXT NOT NULL,
          tasks_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
CREATE TABLE tenants (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
CREATE TABLE user_profiles (
          user_id TEXT PRIMARY KEY,
          display_name TEXT,
          bio TEXT,
          facts_json TEXT NOT NULL DEFAULT '[]',
          preferences_json TEXT NOT NULL DEFAULT '[]',
          updated_at TEXT NOT NULL
        );
CREATE TABLE users (
          id TEXT PRIMARY KEY,
          email TEXT UNIQUE,
          display_name TEXT,
          status TEXT NOT NULL DEFAULT 'active',
          created_at TEXT NOT NULL
        , avatar_url TEXT);
INSERT INTO "users" ("id", "email", "display_name", "status", "created_at", "avatar_url") VALUES ('u1', 'user-one@example.invalid', 'User One', 'active', '2026-08-01T00:00:00.000Z', NULL);
CREATE TABLE workspaces (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        name TEXT NOT NULL,
        mode TEXT NOT NULL,
        source_path TEXT NOT NULL,
        root_path TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
CREATE VIEW sidechat_corpus AS
      SELECT -2*n AS docid,id AS thread_id,'quote' AS field,NULL AS message_id,json_extract(anchor,'$.quote') AS text FROM sidechat_threads
      UNION ALL SELECT -2*n+1,id,'title',NULL,title FROM sidechat_threads
      UNION ALL SELECT 2*n-1,thread_id,'user',id||'_u',question FROM sidechat_turns
      UNION ALL SELECT 2*n,thread_id,'assistant',id||'_a',answer FROM sidechat_turns;
CREATE VIRTUAL TABLE agent_cases_fts USING fts5(
          body,
          case_id UNINDEXED,
          tokenize = 'unicode61'
        );
CREATE VIRTUAL TABLE agent_memory_fts USING fts5(
            key,
            value,
            content=agent_memory,
            content_rowid=rowid
          );
INSERT INTO "agent_memory_fts"("agent_memory_fts") VALUES ('rebuild');
CREATE VIRTUAL TABLE session_history_fts USING fts5(message_id UNINDEXED, session_id UNINDEXED, text, tokenize='trigram');
INSERT INTO "session_history_fts" ("rowid", "message_id", "session_id", "text") VALUES (1, 'msg_66c50d78518742f5bb4689b036d375da', 'session_fe03104e72ea439fb6331994bb988fc6', '[{"type":"text","text":"list the repo files"}]');
INSERT INTO "session_history_fts" ("rowid", "message_id", "session_id", "text") VALUES (2, 'msg_a07749dd68f5447fa6a19e375d4fe748', 'session_fe03104e72ea439fb6331994bb988fc6', '[{"type":"text","text":"Listing."},{"type":"tool_call","toolCallId":"call_seed_1","name":"bash","input":{"command":"ls"}}]');
INSERT INTO "session_history_fts" ("rowid", "message_id", "session_id", "text") VALUES (3, 'msg_af33ad4077444dd5af45ab3d16eeb990', 'session_fe03104e72ea439fb6331994bb988fc6', '[{"type":"tool_result","toolCallId":"call_seed_1","name":"bash","ok":true,"content":"README.md"}]');
INSERT INTO "session_history_fts" ("rowid", "message_id", "session_id", "text") VALUES (4, 'msg_671058e62ea74979805a9beddc925195', 'session_fe03104e72ea439fb6331994bb988fc6', '[{"type":"text","text":"One file: README.md."}]');
INSERT INTO "session_history_fts" ("rowid", "message_id", "session_id", "text") VALUES (5, 'msg_746def241258402e8e239183a2137518', 'session_cdfd61303ea2485bb7ed80959a8357eb', '[{"type":"text","text":"review it"}]');
INSERT INTO "session_history_fts" ("rowid", "message_id", "session_id", "text") VALUES (6, 'msg_d56af9bdb1fe4cf29bbf6822ee0e08d7', 'session_bac063f223ca44d18f447d59bb5245cb', '[{"type":"text","text":"remember I like tea"}]');
CREATE VIRTUAL TABLE sidechat_fts USING fts5(text,content='sidechat_corpus',content_rowid='docid',tokenize='trigram');
INSERT INTO "sidechat_fts"("sidechat_fts") VALUES ('rebuild');
CREATE INDEX bot_functional_members_group ON bot_functional_members(group_id);
CREATE INDEX bot_functional_room_members_group ON bot_functional_room_members(group_id);
CREATE INDEX bot_room_messages_page ON bot_room_messages(room_id,seq);
CREATE INDEX bot_room_turns_queue ON bot_room_turns(room_id,status);
CREATE INDEX bot_room_turns_status ON bot_room_turns(status);
CREATE INDEX bot_rooms_principal ON bot_rooms(principal_id);
CREATE INDEX bot_work_pending ON bot_work_messages(status,seq);
CREATE INDEX idx_agent_cases_agent ON agent_cases(agent_id, created_at DESC);
CREATE INDEX idx_agent_cases_namespace ON agent_cases(namespace, agent_id);
CREATE INDEX idx_agent_cases_session ON agent_cases(session_id);
CREATE INDEX idx_agent_cases_status ON agent_cases(status, agent_id);
CREATE INDEX idx_agent_memory_agent_id ON agent_memory(agent_id);
CREATE INDEX idx_agent_memory_expires_at ON agent_memory(expires_at);
CREATE INDEX idx_agent_memory_scope_key ON agent_memory(scope, namespace, key);
CREATE INDEX idx_agent_memory_session_id ON agent_memory(session_id);
CREATE INDEX idx_agent_memory_tenant_id ON agent_memory(tenant_id);
CREATE INDEX idx_agent_memory_user_id ON agent_memory(user_id);
CREATE INDEX idx_agent_wait_owner ON agent_waits(owner_key,status);
CREATE INDEX idx_approvals_status ON approvals(status);
CREATE INDEX idx_artifacts_session ON artifacts(session_id, created_at);
CREATE INDEX idx_attachments_session ON attachments(session_id, created_at);
CREATE INDEX idx_auth_sessions_expires ON auth_sessions(expires_at);
CREATE INDEX idx_auth_sessions_user ON auth_sessions(user_id);
CREATE INDEX idx_bg_jobs_status ON background_jobs(status, updated_at);
CREATE INDEX idx_bot_routine_notify ON bot_routine_runs(notified);
CREATE INDEX idx_bot_routine_runs ON bot_routine_runs(routine_id,status);
CREATE INDEX idx_bot_routine_status ON bot_routine_runs(status);
CREATE INDEX idx_bots_canonical_session ON bots(canonical_session_id);
CREATE INDEX idx_bots_hidden ON bots(hidden);
CREATE UNIQUE INDEX idx_bots_name_nocase ON bots(name COLLATE NOCASE);
CREATE INDEX idx_capabilities_kind ON capabilities(kind);
CREATE INDEX idx_capabilities_pool ON capabilities(pool);
CREATE INDEX idx_capabilities_trust ON capabilities(trust);
CREATE INDEX idx_capability_bindings_cap
          ON capability_bindings(capability_id, status);
CREATE INDEX idx_context_snapshot_blob_refs_digest
          ON context_snapshot_blob_refs(digest);
CREATE INDEX idx_context_stack_snapshots_session
          ON context_stack_snapshots(session_id, turn_index, created_at);
CREATE INDEX idx_durable_runs_parent ON durable_runs(parent_run_id);
CREATE INDEX idx_durable_runs_session ON durable_runs(session_id, created_at DESC);
CREATE INDEX idx_durable_runs_status ON durable_runs(status);
CREATE INDEX idx_durable_steps_idem ON durable_steps(idempotency_key);
CREATE INDEX idx_durable_steps_phase ON durable_steps(session_id, phase);
CREATE UNIQUE INDEX idx_durable_steps_run_call
    ON durable_steps(run_id, turn, wave_index, tool_call_id) WHERE tool_call_id IS NOT NULL;
CREATE INDEX idx_durable_steps_run_turn ON durable_steps(run_id, turn, wave_index);
CREATE INDEX idx_events_task ON task_events(task_id, created_at);
CREATE INDEX idx_goal_records_session
          ON goal_records(session_id, updated_at DESC);
CREATE INDEX idx_goal_records_status
          ON goal_records(status);
CREATE INDEX idx_history_session_time ON session_messages(session_id,created_at,seq);
CREATE INDEX idx_image_assets_session ON image_assets(session_id, created_at);
CREATE INDEX idx_image_assets_sha ON image_assets(session_id, sha256);
CREATE INDEX idx_library_page_revisions_page ON library_page_revisions(page_id);
CREATE INDEX idx_library_pages_updated ON library_pages(updated_at DESC);
CREATE INDEX idx_mail_to_status ON mailbox(to_agent_id, status, created_at);
CREATE INDEX idx_memory_dream_user ON memory_dream_runs(user_id, dream_date);
CREATE INDEX idx_memory_obs_session ON memory_observations(session_id, created_at DESC);
CREATE INDEX idx_memory_obs_user ON memory_observations(user_id, created_at DESC);
CREATE INDEX idx_message_source ON session_message_sources(session_id,source_id);
CREATE INDEX idx_messages_session ON session_messages(session_id, created_at);
CREATE INDEX idx_oauth_identities_user ON oauth_identities(user_id);
CREATE INDEX idx_orchestration_events_run_id ON orchestration_events(run_id);
CREATE INDEX idx_orchestration_runs_status ON orchestration_runs(status);
CREATE INDEX idx_orchestration_steps_run_id ON orchestration_steps(run_id);
CREATE INDEX idx_project_roots_project ON project_roots(project_id);
CREATE INDEX idx_research_claims_task_id ON research_claims(task_id);
CREATE INDEX idx_research_evidence_task_id ON research_evidence(task_id);
CREATE INDEX idx_research_sources_task_id ON research_sources(task_id);
CREATE INDEX idx_research_tasks_status ON research_tasks(status);
CREATE INDEX idx_resource_owners_user ON resource_owners(kind, user_id);
CREATE INDEX idx_routine_summary_main ON bot_routine_summary_links(main_session_id);
CREATE INDEX idx_scheduler_wake_created ON scheduler_wake(created_at ASC);
CREATE INDEX idx_self_heal_events_run ON self_heal_events(run_id, created_at);
CREATE INDEX idx_self_heal_runs_status ON self_heal_runs(status, updated_at);
CREATE INDEX idx_session_inbox_claim
        ON session_inbox(session_id, target, claimed_at);
CREATE INDEX idx_session_memory_session ON session_memory(session_id, scope);
CREATE INDEX idx_session_messages_key ON session_messages(session_id, key);
CREATE UNIQUE INDEX idx_session_messages_seq ON session_messages(session_id, seq);
CREATE INDEX idx_sessions_agent ON sessions(agent_id);
CREATE INDEX idx_sessions_parent ON sessions(parent_session_id);
CREATE INDEX idx_sessions_status ON sessions(status);
CREATE INDEX idx_swarm_reviews_run_id ON swarm_reviews(swarm_run_id);
CREATE INDEX idx_swarm_runs_status ON swarm_runs(status);
CREATE INDEX idx_swarm_tasks_run_id ON swarm_tasks(swarm_run_id);
CREATE INDEX idx_swarm_tasks_status ON swarm_tasks(status);
CREATE INDEX idx_tasks_parent ON tasks(parent_task_id);
CREATE INDEX idx_tasks_status ON tasks(status);
CREATE INDEX idx_team_plan_reviews_plan ON team_plan_reviews(plan_id);
CREATE INDEX idx_team_plans_session ON team_plans(session_id);
CREATE INDEX idx_team_plans_status ON team_plans(status);
CREATE INDEX idx_workspaces_task ON workspaces(task_id);
CREATE INDEX sidechat_owner_updated ON sidechat_threads(owner,updated DESC);
CREATE INDEX sidechat_quote ON sidechat_threads(owner,lower(trim(json_extract(anchor,'$.quote'))));
CREATE UNIQUE INDEX sidechat_running ON sidechat_turns(thread_id) WHERE status='generating';
CREATE INDEX sidechat_session ON sidechat_threads(session_id);
CREATE INDEX sidechat_turn_order ON sidechat_turns(thread_id,n);
CREATE INDEX software_invocations_request ON software_invocations(request_hash,state,write_effect);
CREATE INDEX software_invocations_scope ON software_invocations(principal,bot_id,connector_id,seq DESC);
CREATE INDEX software_invocations_session ON software_invocations(session_id,state,started_at);
CREATE INDEX software_invocations_state ON software_invocations(state,seq);
CREATE INDEX software_invocations_task ON software_invocations(task_id,state);
CREATE TRIGGER agent_memory_ad AFTER DELETE ON agent_memory BEGIN
            INSERT INTO agent_memory_fts(agent_memory_fts, rowid, key, value)
              VALUES('delete', old.rowid, old.key, old.value);
          END;
CREATE TRIGGER agent_memory_ai AFTER INSERT ON agent_memory BEGIN
            INSERT INTO agent_memory_fts(rowid, key, value) VALUES (new.rowid, new.key, new.value);
          END;
CREATE TRIGGER agent_memory_au AFTER UPDATE ON agent_memory BEGIN
            INSERT INTO agent_memory_fts(agent_memory_fts, rowid, key, value)
              VALUES('delete', old.rowid, old.key, old.value);
            INSERT INTO agent_memory_fts(rowid, key, value) VALUES (new.rowid, new.key, new.value);
          END;
CREATE TRIGGER agent_memory_source_delete AFTER DELETE ON agent_memory BEGIN
          DELETE FROM agent_memory_sources WHERE memory_id=old.id;
        END;
CREATE TRIGGER context_stack_snapshots_ad
        AFTER DELETE ON context_stack_snapshots
        BEGIN
          DELETE FROM context_snapshot_blob_refs WHERE snapshot_id = old.id;
          DELETE FROM context_snapshot_blobs
          WHERE NOT EXISTS (
            SELECT 1 FROM context_snapshot_blob_refs r
            WHERE r.digest = context_snapshot_blobs.digest
          );
        END;
CREATE TRIGGER session_history_delete AFTER DELETE ON session_messages BEGIN
          DELETE FROM session_history_fts WHERE message_id=old.id;
        END;
CREATE TRIGGER session_history_insert AFTER INSERT ON session_messages
          WHEN new.surface_op IS NULL OR new.surface_op='append' BEGIN
            INSERT INTO session_history_fts(message_id,session_id,text) VALUES(new.id,new.session_id,new.parts_json);
          END;
CREATE TRIGGER sidechat_answer_au AFTER UPDATE OF answer ON sidechat_turns WHEN OLD.answer!=NEW.answer BEGIN
      INSERT INTO sidechat_fts(sidechat_fts,rowid,text) VALUES('delete',2*OLD.n,OLD.answer);
      INSERT INTO sidechat_fts(rowid,text) VALUES(2*NEW.n,NEW.answer);
    END;
CREATE TRIGGER sidechat_thread_ad AFTER DELETE ON sidechat_threads BEGIN
      INSERT INTO sidechat_fts(sidechat_fts,rowid,text) VALUES('delete',-2*OLD.n,json_extract(OLD.anchor,'$.quote')),('delete',-2*OLD.n+1,OLD.title);
    END;
CREATE TRIGGER sidechat_thread_ai AFTER INSERT ON sidechat_threads BEGIN
      INSERT INTO sidechat_fts(rowid,text) VALUES(-2*NEW.n,json_extract(NEW.anchor,'$.quote')),(-2*NEW.n+1,NEW.title);
    END;
CREATE TRIGGER sidechat_title_au AFTER UPDATE OF title ON sidechat_threads
    WHEN OLD.title != NEW.title BEGIN
      INSERT INTO sidechat_fts(sidechat_fts, rowid, text) VALUES('delete', -2 * OLD.n + 1, OLD.title);
      INSERT INTO sidechat_fts(rowid, text) VALUES(-2 * NEW.n + 1, NEW.title);
    END;
CREATE TRIGGER sidechat_turn_ad AFTER DELETE ON sidechat_turns BEGIN
      INSERT INTO sidechat_fts(sidechat_fts,rowid,text) VALUES('delete',2*OLD.n-1,OLD.question),('delete',2*OLD.n,OLD.answer);
    END;
CREATE TRIGGER sidechat_turn_ai AFTER INSERT ON sidechat_turns BEGIN
      INSERT INTO sidechat_fts(rowid,text) VALUES(2*NEW.n-1,NEW.question),(2*NEW.n,NEW.answer);
    END;
COMMIT;
