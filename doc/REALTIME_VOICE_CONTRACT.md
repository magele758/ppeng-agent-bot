# RealtimeAgent (OpenAI Realtime GA / `fish-realtime`) — Current Contract

This document records behavior verified in the current source. Settings live in `daemon_control` KV; no new `RAW_AGENT_*` switches. H20 upstream `:8795` remains compatible and unchanged.

## 1. Settings Contract (`packages/core/src/realtime-voice/`)

- KV key in `daemon_control`: `REALTIME_VOICE_SETTINGS_KEY = 'realtime_voice_settings'`.
- Zero new `RAW_AGENT_*` env vars.
- Types live in `packages/core/src/realtime-voice/types.ts` (already committed in Wave 0).
- Exports from `packages/core/src/realtime-voice/index.ts`, re-exported from `packages/core/src/exports/public.ts` (and therefore `@ppeng/agent-core`):
  - `REALTIME_VOICE_SETTINGS_KEY = 'realtime_voice_settings'`
  - `DEFAULT_REALTIME_VOICE_SETTINGS: RealtimeVoiceSettings`:
    ```ts
    {
      enabled: false,
      endpointUrl: '',
      instructions: '',
      audioFormat: 'pcm_24khz',
      enableTools: true,
      persistTranscript: true,
      voiceLabel: 'Lydia (audio-book / Koto)',
    }
    ```
  - Optional KV booleans: `enableUserStt`, `enableDualBrain`, `enableWsTransport`; `resolveRealtimeVoiceAgentOptions(settings)` defaults each to `true` when absent. These persist in the same KV record; they are not environment variables.
  - `readRealtimeVoiceSettings(store: { getDaemonControl<T>(key: string): T | undefined }): RealtimeVoiceSettings`
  - `writeRealtimeVoiceSettings(store: { getDaemonControl<T>(key: string): T | undefined; setDaemonControl(key: string, value: unknown): void }, patch: Partial<RealtimeVoiceSettings>): RealtimeVoiceSettings`
    - Rejects unknown keys.
    - Trims `endpointUrl`, `instructions`, `voiceLabel`.
    - Validates `endpointUrl`: empty string allowed ONLY when `next.enabled === false`; when non-empty (or `next.enabled === true`), must parse via `new URL(...)` with `protocol === 'ws:' || protocol === 'wss:'` and non-empty `hostname`.
    - Validates `audioFormat` in `['pcm_24khz', 'g711_ulaw_8khz']`.
    - Validates `instructions.length <= 8000`, `voiceLabel.length <= 120`, booleans for `enabled`, `enableTools`, `persistTranscript`; optional `enableUserStt`, `enableDualBrain`, and `enableWsTransport` are booleans when supplied. `resolveRealtimeVoiceAgentOptions(settings)` defaults each to `true` when absent.
  - `validateRealtimeEndpointUrl(raw: string): string` (returns trimmed valid `ws://`/`wss://` URL or throws `Error`)
  - `deriveRealtimeHealthUrl(endpointUrl: string): string`:
    - Converts `ws://host:port/v1/realtime` → `http://host:port/health` and `wss://host:port/...` → `https://host:port/health`.
    - Returns `''` when `endpointUrl.trim() === ''`.
    - Throws `Error` for invalid or non-`ws:`/`wss:` URLs.
  - `toWireAudioFormat(format: RealtimeVoiceAudioFormat): RealtimeVoiceWireFormat`:
    - `'pcm_24khz'` → `{ type: 'audio/pcm', rate: 24000 }`
    - `'g711_ulaw_8khz'` → `{ type: 'audio/pcmu' }`

## 2. Daemon Bridge & HTTP/SSE API (`apps/daemon/src/`)

### Bridge Manager (`apps/daemon/src/realtime-voice-bridge.ts`)

- Export `RealtimeVoiceBridgeManager`, `probeRealtimeVoiceHealth`, `isReadOnlyVoiceTool`, `buildVoiceSessionInstructions`, and injectable `RealtimeWebSocketLike` / `WebSocketFactory` interfaces.
- Uses Node 22 global `WebSocket` by default; injectable `webSocketFactory?: (url: string) => RealtimeWebSocketLike` for deterministic unit tests without network.
- OpenAI Realtime GA protocol (`fish-realtime` compatible):
  1. Connects to `settings.endpointUrl`.
  2. On upstream `session.created`, sends `session.update`:
     ```json
     {
       "type": "session.update",
       "session": {
         "instructions": "<composed persona + custom instructions>",
         "tools": [/* tools exposed by the current voice policy */],
         "audio": {
           "input": { "format": { "type": "audio/pcm", "rate": 24000 } },
           "output": { "format": { "type": "audio/pcm", "rate": 24000 } }
         }
       }
     }
     ```
  3. Incoming `appendAudio(sessionId, callId, base64Audio)` forwards `{ type: 'input_audio_buffer.append', audio: base64Audio }` to upstream WS (buffering up to 25 frames while connecting, dropping oldest if full).
  4. Upstream events are translated to `RealtimeVoiceSseEvent`; the complete typed event union and separate Bot Goals SSE events are listed in “Current V2 integrations” below.
     - `session.updated` → `voice_state` (`phase: 'listening'`)
     - `input_audio_buffer.speech_started` → `speech_started` (`audioStartMs`) + `voice_state` (`phase: 'listening'`)
     - `input_audio_buffer.speech_stopped` → `speech_stopped` (`audioEndMs`)
     - `response.created` → `voice_state` (`phase: 'speaking'`)
     - `response.output_audio.delta` → `audio_delta` (`responseId`, `itemId`, `delta`, `audioFormat`); the SSE/JSON event associates audio with its response and item. The WS binary header carries only frame type, format, and sequence.
     - `response.output_audio_transcript.delta` → `transcript_delta` (`responseId`, `itemId`, `delta`)
     - `response.output_audio_transcript.done` → persists assistant transcript if `persistTranscript && transcript.trim()` via `runtime.store.appendMessage(sessionId, 'assistant', [{ type: 'text', text: transcript.trim() }], { key: \`realtime-voice:\${callId}:\${itemId}\` })` (idempotent by deduplicating per `callId:itemId`), emits `transcript_done` with `persisted`.
     - `response.function_call_arguments.done` → bridge verifies the tool was advertised, reloads scoped session/tool context, and applies current permission and approval policy before execution. Dual-brain mode uses `evaluateVoiceToolExecution`; successful `tool_search` may hot-mount eligible results. Tool output is redacted and returned as `function_call_output`. This direct bridge execution does not go through core `toolsForTurn`, so it does not apply `SourceLedger` / `sourceScopeVerdict` source-scope verdicts.
     - `response.done` → `response_done` + `voice_state` (`phase: 'listening'`)
     - `error` → `error`
   5. `control(sessionId, callId, body)` accepts `cancel`, `greet`, `prompt`, `truncate`, and `context_sync` over HTTP and WS:
     - `cancel` → `response.cancel`; `greet` → `response.create`.
     - `prompt` requires trimmed text (max 4000 chars), creates a user conversation item, then sends `response.create`; it is also appended to history when transcript persistence is enabled.
     - `truncate` requires `itemId` and finite nonnegative `audioEndMs` (`responseId` optional), sends `conversation.item.truncate` with content index 0 and rounded audio end, then `response.cancel`.
     - `context_sync` requires trimmed text (max 4000 chars) and creates a user conversation item only, mirroring text already recorded by text chat.
     - Before upstream handshake completion, controls queue up to 25 entries; excess controls are rejected.
  6. `hangup(sessionId, callId)` and `destroy()` immediately close upstream WS, end SSE streams, remove from active map, and clear idle timers.
  7. One active call per `sessionId`: starting a new call on the same session cleanly hangs up any prior active call on that session.
  8. See the four-tier voice tool policy below; do not use the legacy allowlist/approval predicate.

### Daemon Routes (`apps/daemon/src/routes/realtime-voice.ts` + `app.ts` + `access/policy.ts`)

| Method & Pattern | Access Class in `policy.ts` | Request / Response |
| --- | --- | --- |
| `GET /api/realtime-voice/settings` | `AUTHENTICATED` | `200 { settings, defaults, healthUrl }` |
| `PATCH /api/realtime-voice/settings` | `ADMIN` | Body: `Partial<RealtimeVoiceSettings>` → `200 { settings, defaults, healthUrl }` or `400` |
| `GET /api/realtime-voice/health` | `AUTHENTICATED` | Probes saved `endpointUrl` → `200 { health: RealtimeVoiceHealthResult }` |
| `POST /api/realtime-voice/probe` | `ADMIN` | Body: `{ endpointUrl?: string }` → `200 { health: RealtimeVoiceHealthResult }` or `400` |
| `POST /api/sessions/:id/realtime-voice/start` | `session` (`owner('session', ...)`) | Body: `{ instructions?: string, voiceLabel?: string }` → `201 { callId, sessionId, audioFormat, voiceLabel }` (or `400` if disabled / endpoint missing) |
| `POST /api/sessions/:id/realtime-voice/:callId/ws-ticket` | `session` (`owner('session', ...)`) | Verifies the call belongs to the session; sets `Cache-Control: no-store`; binds request `Origin` and authenticated `userId` into a one-use 30-second ticket and returns `201 { callId, ticket, wsUrl, expiresAt, transport: 'ws' }` (honoring `x-forwarded-proto` / `x-forwarded-host` when present). If WS is disabled, returns `200` with `{ callId, ticket: '', wsUrl: '', expiresAt, transport: 'http_sse' }`. |
| `GET /api/sessions/:id/realtime-voice/:callId/events` | `session` (`owner('session', ...)`) | SSE (`sseInit`); initial `voice_state`; `X-Accel-Buffering: no`; drops downlink `audio_delta` under write backpressure while preserving control/transcript/error events; `404` for unknown call |
| `POST /api/sessions/:id/realtime-voice/:callId/audio` | `session` (`owner('session', ...)`) | Body: `{ audio: string }` (base64 PCM16/PCMU, max 256 KiB) → `204` |
| `POST /api/sessions/:id/realtime-voice/:callId/control` | `session` (`owner('session', ...)`) | HTTP and WS accept `cancel`, `greet`, `prompt`, `truncate`, `context_sync`, and `playout_drained`; stale `truncate` requests whose `responseId` does not match the active response are ignored without advancing `floorEpoch`. |
| `DELETE /api/sessions/:id/realtime-voice/:callId` | `session` (`owner('session', ...)`) | `200 { ok: true, closed: boolean }` |
| `GET /api/bots/:id/goals/events?sessionId=<id>` | Existing Bot goal/session visibility scope | SSE `goals_snapshot` initially and `goals_changed` after digest change (400 ms polling); keepalive every 20 s. This is a separate stream from call SSE. |

- **IMPORTANT**: Do NOT modify `apps/daemon/src/server.ts` (formal-fingerprinted). `RealtimeVoiceBridgeManager` lifecycle is managed via `realtimeVoiceRoutes(runtime)` with shutdown cleanup and idle call GC.

### Current V2 integrations

#### Four-tier voice tools

`classifyVoiceToolTier` in `apps/daemon/src/realtime-voice-tool-policy.ts` uses explicit name overrides and defaults unclassified tools to `L2_approval`. Policy levels:

| Tier | Contract |
|---|---|
| `L0_readonly` | Exact registered read-only names / gateway read tools; still subject to exposure, session permission, `approvalMode`, function-valued `needsApproval(context, args)`, approval policy, and path policy. Includes workspace/file, memory/history, artifact/attachment, search/skill, visual analysis, Bot/task read, and quote/fundamental/news tools. |
| `L1_controlled_edit` | `write_file`, `edit_file`, `TodoWrite`, and gateway actions `dispatch_agent_task`, `steer_or_cancel_goal`, `respond_approval`; permission/policy gates still apply. |
| `L2_approval` | Explicit approval list: `bash`, `bg_run`, `work_evidence`, `goal_dispatch`, `goal_checkpoint`, `wait_for`, selected Bot/Lab changes. Unclassified tools also default here. Only approval-capable listed names or `mcp_`/`bot_`/`lab_` names may enter approval flow; otherwise denied. |
| `L3_delegate` | Explicit block set: `claude_code`, `codex_exec`, `cursor_agent`, `bot_delegate`, `goal_stack`. These are denied for direct voice execution; `sideEffectLevel: 'none'` cannot override name tier. |

The four levels are not inferred from `sideEffectLevel` alone. The old fixed read-only predicate is obsolete; a function-valued approval requirement is evaluated with invocation context and arguments. `tool_search` results are hot-mounted into a subsequent upstream `session.update` strictly for L0 safe read-only candidates passing live exposure/permission/tier checks (limit 4 per search batch and 24 advertised tools total; L1 write, L2 MCP, and L3 tools are never hot-mounted).

#### Current V2 integration summary

- `compileVoiceBrainContext` in `packages/core/src/realtime-voice/voice-context-compiler.ts` exposes compiled instructions, structured `seedMessages`, digest, active-goal count and workspace/media/skill summaries/effective tool names. `media-context.ts` exposes parsed media projection. The active bridge calls `compileVoiceBrainContext` during upstream configuration and supplies its instructions, seed messages, and effective tool names.
- The bridge captures incoming speech and emits `user_transcript_placeholder` followed by `user_transcript_done`; user speech transcription/fallback is handled in the bridge path without a browser STT request, preserving serialized WAL order across write-lock retries and late upstream overrides.
- `realtime-voice-tool-policy.ts` provides four-tier tool classification and execution evaluation. `tool_search` is L0 and strictly hot-mounts only L0 safe read-only candidates (capped at four additions per batch). Before executing any tool (and again after approval), the bridge runs the same `SourceLedger` + `sourceScopeVerdict` provenance check used by `packages/core/src/runtime/tool-loop.ts` and records external tool outputs into `SourceLedger`.
- When dual-brain mode is enabled, the bridge registers five gateway tools: `inspect_goals`, `dispatch_agent_task`, `steer_or_cancel_goal`, `get_task_result`, `respond_approval`. Operations are scoped to the call's principal/session; goal updates use revision checks and dispatches are deduplicated. `respond_approval` requires an explicit in-scope pending approval ID and forbids voice self-approval (`decision === 'approve'`) of any voice-initiated (`voice_approval:` / `realtime-voice:`), policy-mandated, path-policy, machine-bound, `ar:`/`source-scope:`, or high-risk approval (those require authenticated user confirmation in `ApprovalBanner`).
- `RealtimeVoiceWsServer` (`apps/daemon/src/realtime-voice-ws.ts`) serves `GET /ws/realtime-voice`. `issueTicket()` creates a one-use random ticket (default 30-second expiry) bound to `callId`, `sessionId`, optional `userId`, and request `Origin`; upgrade rejects mismatched `Origin` with `403` without consuming the ticket (RFC 6455 §10.2) and enforces single-use consumption on valid upgrades. Frames and reassembled messages are bounded at 256 KiB; outbound SSE/WS and upstream `bufferedAmount` enforce backpressure by shedding audio frames while preserving control events. Client audio header bytes: type `1`, format (`0` PCM24k, `1` G.711 — validated against the call's negotiated input format), 16-bit sequence, followed by audio. Server audio uses type `2` preceded by JSON `{ type: 'audio_meta', responseId, itemId, format }` whenever the active response/item changes. Text frames are JSON dispatched to control handlers.
- Ticket issuance is session-owner scoped with `Cache-Control: no-store`. The route returns `201` with `{ callId, ticket, wsUrl, expiresAt, transport: 'ws' }`, or `200` with an empty-ticket `http_sse` response when WS is disabled. The browser bounds ticket acquisition + WS handshake under a shared abortable deadline and falls back to HTTP/SSE on connect/reconnect timeout or failure.
- `RealtimeVoiceControlAction` actions are `cancel`, `greet`, `prompt`, `truncate`, `context_sync`, and `playout_drained`. WS JSON controls are parsed and dispatched to `RealtimeVoiceBridgeManager.control` using the same parser as HTTP controls.
- `GET /api/bots/:id/goals/events?sessionId=...` (bot goal routes) sends SSE `goals_snapshot` initially and `goals_changed` when the 400 ms poll digest changes; 20 s keepalive. `RealtimeVoiceSseEvent` declares 15 event names: `voice_state`, `audio_delta`, `transcript_delta`, `transcript_done`, `user_transcript_placeholder`, `user_transcript_done`, `speech_started`, `speech_stopped`, `tool_call`, `approval_required`, `goal_update`, `announcement`, `transport_state`, `response_done`, `error`. Goal SSE names are separate; only events emitted by the active bridge are observable on that call. HTTP voice SSE forwards bridge events by event type; WS emits JSON event frames.
- The active bridge monitors scoped goal/approval changes and uses the floor queue priority `approval > terminal > pending_review > milestone` to schedule announcements, respecting estimated audio playout duration / `playout_drained` confirmation, 5.2 s post-tool cooldown, and automatic slot release on upstream error or timeout.

HTTP/SSE route authorization declarations are in `apps/daemon/src/access/policy.ts`. The existing H20 upstream remains `:8795`; do not change its protocol or voice deployment.
- Session endpoints, including `/ws-ticket`, use `:id` for session ownership and reject another user's access. `/ws-ticket` returns `Cache-Control: no-store` and binds request `Origin` for RFC 6455 §10.2 upgrade validation.

## 3. Web Console Client & UI Contract (`apps/web-console/`)

### CRAP Gate Rule (STRICT)
Every new or edited non-test function in `apps/web-console/**/*.ts(x)` MUST have **cyclomatic complexity ≤ 5** (count `if`, `?:`, `&&`, `||`, `??`, `for`, `while`, `case`, `catch` — keep every function ≤ 4 branches!). Never add a branch to any existing large function in `PlayPanel.tsx`, `LiteComposer.tsx`, or `LiteWorkspace.tsx`; always extract small helper components/functions.

### Audio & Client Modules (`apps/web-console/`)
- `public/realtime-capture-worklet.js`:
  - `AudioWorkletProcessor` named `'realtime-capture'`.
  - Downsamples to `24000` Hz mono PCM16, batching `1920` samples (~80 ms) per message `{ pcm16: Int16Array, rms: number }`.
  - When `muted === true`, **MUST STILL emit zero-filled `Int16Array(1920)` frames** at the same 80 ms cadence (with `rms: 0`) so `fish-realtime`'s 320 ms session clock keeps advancing!
- `lib/realtime-voice-audio.ts`:
  - `REALTIME_PCM_SAMPLE_RATE = 24000`
  - `REALTIME_ULAW_SAMPLE_RATE = 8000`
  - `pcm16Base64ToFloat32(b64: string): Float32Array<ArrayBuffer>`
  - `int16ToBase64(samples: Int16Array): string`
  - `encodePcm16ToUlawBase64(pcm24k: Int16Array): string` (decimates 3:1 24k→8k + μ-law)
  - `ulawBase64ToFloat32(b64: string): Float32Array<ArrayBuffer>`
  - `decodeAudioDeltaToFloat32(b64: string, format: RealtimeVoiceAudioFormat): { samples: Float32Array<ArrayBuffer>; sampleRate: number }`
  - `createSilentFrame(sampleCount?: number): Int16Array`
  - `computeRmsLevel(samples: Int16Array): number`
  - `RealtimePlaybackQueue` class (`enqueue(samples, sampleRate?)`, `interrupt()`, `get bufferedSeconds()`, `dispose()`)
  - `startRealtimeMicCapture(options: { onFrame: (pcm16: Int16Array, rms: number) => void; workletUrl?: string }): Promise<{ setMuted(muted: boolean): void; stop(): void }>`
- `lib/realtime-voice.ts`:
  - Mirror types (`RealtimeVoiceSettings`, `RealtimeVoiceAudioFormat`, `RealtimeVoiceHealthResult`, `RealtimeVoiceCallPhase`, `RealtimeVoiceSseEvent`, `RealtimeVoiceSettingsResponse`); the call-event union contains 15 variants, including user transcript placeholders/results, approval, goal, announcement and transport events (listed in §2 Current V2 integrations).
  - `DEFAULT_REALTIME_VOICE_SETTINGS`
  - `fetchRealtimeVoiceSettings(): Promise<RealtimeVoiceSettingsResponse>`
  - `saveRealtimeVoiceSettings(patch: Partial<RealtimeVoiceSettings>): Promise<RealtimeVoiceSettingsResponse>`
  - `fetchRealtimeVoiceHealth(): Promise<RealtimeVoiceHealthResult>`
  - `probeRealtimeVoiceEndpoint(endpointUrl?: string): Promise<RealtimeVoiceHealthResult>`
  - `startRealtimeVoiceCall(sessionId: string, body?: { instructions?: string; voiceLabel?: string }): Promise<{ callId: string; sessionId: string; audioFormat: RealtimeVoiceAudioFormat; voiceLabel: string }>`
  - `realtimeVoiceEventsUrl(sessionId: string, callId: string): string`
  - `sendRealtimeVoiceAudio(sessionId: string, callId: string, audio: string): Promise<void>`
  - `sendRealtimeVoiceControl(sessionId: string, callId: string, body: RealtimeVoiceControlBody): Promise<void>`; supports `cancel | greet | prompt | truncate | context_sync | playout_drained`.
  - `stopRealtimeVoiceCall(sessionId: string, callId: string): Promise<void>`

### i18n Keys (`realtimeVoice.*` + `settingsEntries.realtimeVoice.*`)
Add matching keys in BOTH `apps/web-console/lib/i18n/messages/zh/realtimeVoice.ts` and `en/realtimeVoice.ts` (registered in `zh/index.ts` and `en/index.ts`, remembering `en/index.ts` uses `satisfies Messages`, do NOT put `as const` on `en/realtimeVoice.ts` export!), plus `settingsEntries.realtimeVoice.{title,keywords}` in `zh/settingsEntries.ts` and `en/settingsEntries.ts`:
- `settingsEntries.realtimeVoice.title` / `.keywords`
- `realtimeVoice.settings.title`
- `realtimeVoice.settings.desc`
- `realtimeVoice.settings.enabledLabel` / `.enabledHint`
- `realtimeVoice.settings.endpointLabel` / `.endpointHint` / `.endpointPlaceholder`
- `realtimeVoice.settings.healthUrlPrefix`
- `realtimeVoice.settings.voiceLabel` / `.voiceHint` / `.voicePlaceholder`
- `realtimeVoice.settings.formatLabel` / `.formatHint` / `.formatPcm24k` / `.formatUlaw8k`
- `realtimeVoice.settings.toolsLabel` / `.toolsHint`
- `realtimeVoice.settings.persistLabel` / `.persistHint`
- `realtimeVoice.settings.instructionsLabel` / `.instructionsHint` / `.instructionsPlaceholder`
- `realtimeVoice.settings.save` / `.saving` / `.probe` / `.probing`
- `realtimeVoice.settings.probeOnline` (interpolates `{sessions}`, `{capacity}`, `{latencyMs}`)
- `realtimeVoice.settings.probeOffline` (interpolates `{error}`)
- `realtimeVoice.settings.invalidUrl`
- `realtimeVoice.call.start` / `.stop` / `.startTitle` / `.mute` / `.unmute` / `.interrupt` / `.hangup`
- `realtimeVoice.call.phaseConnecting` / `.phaseReady` / `.phaseListening` / `.phaseSpeaking` / `.phaseToolRunning` / `.phaseError`
- `realtimeVoice.call.mutedHint`
- `realtimeVoice.call.captionPlaceholder`
- `realtimeVoice.call.toolRunning` (interpolates `{name}`)
- `realtimeVoice.call.micUnavailable`
- `realtimeVoice.call.noSession`
- `realtimeVoice.call.voiceBadge` (interpolates `{voice}`)

## 4. Test & Acceptance Coverage Map

Every test file added MUST be covered by `package.json` `test:unit` globs (`packages/core/test/**/*.test.ts`, `apps/daemon/test/**/*.test.ts`, `apps/web-console/lib/**/*.test.ts`, `apps/web-console/components/**/*.test.ts`).
Every temp directory MUST use `createTempDir(t, prefix)` (never raw `mkdtempSync(tmpdir())`).
Tag tests with `[AC:realtime-voice#AC-1]` through `[AC:realtime-voice#AC-7]`.
