# Realtime Voice (OpenAI Realtime GA / `fish-realtime`) — Wave 0 Frozen Contract

All Wave 1 parallel shards MUST adhere strictly to this contract.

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
  - `readRealtimeVoiceSettings(store: { getDaemonControl<T>(key: string): T | undefined }): RealtimeVoiceSettings`
  - `writeRealtimeVoiceSettings(store: { getDaemonControl<T>(key: string): T | undefined; setDaemonControl(key: string, value: unknown): void }, patch: Partial<RealtimeVoiceSettings>): RealtimeVoiceSettings`
    - Rejects unknown keys.
    - Trims `endpointUrl`, `instructions`, `voiceLabel`.
    - Validates `endpointUrl`: empty string allowed ONLY when `next.enabled === false`; when non-empty (or `next.enabled === true`), must parse via `new URL(...)` with `protocol === 'ws:' || protocol === 'wss:'` and non-empty `hostname`.
    - Validates `audioFormat` in `['pcm_24khz', 'g711_ulaw_8khz']`.
    - Validates `instructions.length <= 8000`, `voiceLabel.length <= 120`, booleans for `enabled`, `enableTools`, `persistTranscript`.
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
         "tools": [/* safe read-only function defs when enableTools=true */],
         "audio": {
           "input": { "format": { "type": "audio/pcm", "rate": 24000 } },
           "output": { "format": { "type": "audio/pcm", "rate": 24000 } }
         }
       }
     }
     ```
  3. Incoming `appendAudio(sessionId, callId, base64Audio)` forwards `{ type: 'input_audio_buffer.append', audio: base64Audio }` to upstream WS (buffering up to 25 frames while connecting, dropping oldest if full).
  4. Upstream events translated to `RealtimeVoiceSseEvent`:
     - `session.updated` → `voice_state` (`phase: 'listening'`)
     - `input_audio_buffer.speech_started` → `speech_started` (`audioStartMs`) + `voice_state` (`phase: 'listening'`)
     - `input_audio_buffer.speech_stopped` → `speech_stopped` (`audioEndMs`)
     - `response.created` → `voice_state` (`phase: 'speaking'`)
     - `response.output_audio.delta` → `audio_delta` (`responseId`, `itemId`, `delta`, `audioFormat`)
     - `response.output_audio_transcript.delta` → `transcript_delta` (`responseId`, `itemId`, `delta`)
     - `response.output_audio_transcript.done` → persists assistant transcript if `persistTranscript && transcript.trim()` via `runtime.store.appendMessage(sessionId, 'assistant', [{ type: 'text', text: transcript.trim() }], { key: \`realtime-voice:\${callId}:\${itemId}\` })` (idempotent by deduplicating per `callId:itemId`), emits `transcript_done` with `persisted`.
     - `response.function_call_arguments.done` → if `enableTools` and tool is an authorized safe read-only tool, emits `tool_call` (`running`), runs tool with safe session context, sends `{ type: 'conversation.item.create', item: { type: 'function_call_output', call_id, output } }` (DO NOT send `response.create` — `fish-realtime` resumes automatically!), emits `tool_call` (`done` / `error`). Unauthorized or non-read-only tools return an error JSON string as `function_call_output` and are NEVER executed.
     - `response.done` → `response_done` + `voice_state` (`phase: 'listening'`)
     - `error` → `error`
  5. `control(sessionId, callId, body)`:
     - `{ action: 'cancel' }` → `{ type: 'response.cancel' }`
     - `{ action: 'greet' }` → `{ type: 'response.create' }`
     - `{ action: 'prompt', text }` → `{ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } }` + `{ type: 'response.create' }`
  6. `hangup(sessionId, callId)` and `destroy()` immediately close upstream WS, end SSE streams, remove from active map, and clear idle timers.
  7. One active call per `sessionId`: starting a new call on the same session cleanly hangs up any prior active call on that session.
  8. Safe read-only tools allowlist for voice calls: tools whose contract has `readOnly === true` OR are in an explicit safe read-only set (`memory_get`, `memory_search`, `read_file`, `glob_files`, `grep_files`, `list_files`, `read_chat_attachment`, `search_chat_attachment`, `quote_get`, `fundamentals_get`, `news_search`) AND NOT requiring approval (`!tool.needsApproval`).

### Daemon Routes (`apps/daemon/src/routes/realtime-voice.ts` + `app.ts` + `access/policy.ts`)

| Method & Pattern | Access Class in `policy.ts` | Request / Response |
| --- | --- | --- |
| `GET /api/realtime-voice/settings` | `AUTHENTICATED` | `200 { settings, defaults, healthUrl }` |
| `PATCH /api/realtime-voice/settings` | `ADMIN` | Body: `Partial<RealtimeVoiceSettings>` → `200 { settings, defaults, healthUrl }` or `400` |
| `GET /api/realtime-voice/health` | `AUTHENTICATED` | Probes saved `endpointUrl` → `200 { health: RealtimeVoiceHealthResult }` |
| `POST /api/realtime-voice/probe` | `ADMIN` | Body: `{ endpointUrl?: string }` → `200 { health: RealtimeVoiceHealthResult }` or `400` |
| `POST /api/sessions/:id/realtime-voice/start` | `session` (`owner('session', ...)`) | Body: `{ instructions?: string, voiceLabel?: string }` → `201 { callId, sessionId, audioFormat, voiceLabel }` (or `400` if disabled / endpoint missing) |
| `GET /api/sessions/:id/realtime-voice/:callId/events` | `session` (`owner('session', ...)`) | SSE stream (`sseInit`); immediately emits initial `voice_state` event; `404` if callId not found for session |
| `POST /api/sessions/:id/realtime-voice/:callId/audio` | `session` (`owner('session', ...)`) | Body: `{ audio: string }` (base64 PCM16/PCMU, max 256 KB) → `204` or `200 { ok: true }` |
| `POST /api/sessions/:id/realtime-voice/:callId/control` | `session` (`owner('session', ...)`) | Body: `{ action: 'cancel' \| 'greet' \| 'prompt', text?: string }` → `200 { ok: true }` |
| `DELETE /api/sessions/:id/realtime-voice/:callId` | `session` (`owner('session', ...)`) | `200 { ok: true, closed: boolean }` |

- **IMPORTANT**: Do NOT modify `apps/daemon/src/server.ts` (it is formal-fingerprinted in `specs/formal/restart-review.json`). Manage `RealtimeVoiceBridgeManager` lifecycle cleanly via `realtimeVoiceRoutes(runtime)` with `process.once('SIGTERM', ...)` / `process.once('SIGINT', ...)` and idle call GC.
- `scripts/test/route-access-contract.test.mjs` MUST pass! (Remember: `GET /api/sessions/:id/realtime-voice/:callId/events` uses `:id` for session ownership so `owner('session', byParam('id', ...))` rejects User B with 403/404 automatically!).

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
  - Mirror types (`RealtimeVoiceSettings`, `RealtimeVoiceAudioFormat`, `RealtimeVoiceHealthResult`, `RealtimeVoiceCallPhase`, `RealtimeVoiceSseEvent`, `RealtimeVoiceSettingsResponse`).
  - `DEFAULT_REALTIME_VOICE_SETTINGS`
  - `fetchRealtimeVoiceSettings(): Promise<RealtimeVoiceSettingsResponse>`
  - `saveRealtimeVoiceSettings(patch: Partial<RealtimeVoiceSettings>): Promise<RealtimeVoiceSettingsResponse>`
  - `fetchRealtimeVoiceHealth(): Promise<RealtimeVoiceHealthResult>`
  - `probeRealtimeVoiceEndpoint(endpointUrl?: string): Promise<RealtimeVoiceHealthResult>`
  - `startRealtimeVoiceCall(sessionId: string, body?: { instructions?: string; voiceLabel?: string }): Promise<{ callId: string; sessionId: string; audioFormat: RealtimeVoiceAudioFormat; voiceLabel: string }>`
  - `realtimeVoiceEventsUrl(sessionId: string, callId: string): string`
  - `sendRealtimeVoiceAudio(sessionId: string, callId: string, audio: string): Promise<void>`
  - `sendRealtimeVoiceControl(sessionId: string, callId: string, body: { action: 'cancel' | 'greet' | 'prompt'; text?: string }): Promise<void>`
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
