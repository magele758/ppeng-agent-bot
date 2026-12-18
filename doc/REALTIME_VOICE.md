# 实时语音（OpenAI Realtime GA / fish-realtime）

全双工 RealtimeAgent（OpenAI Realtime GA / `fish-realtime`）。浏览器只与本机 Lab/daemon 通信；daemon 再连接上游。配置保存在 `daemon_control` KV，经 Lab 管理，**不新增** `RAW_AGENT_*` 环境变量。

架构与当前契约见 [`REALTIME_VOICE_CONTRACT.md`](REALTIME_VOICE_CONTRACT.md)。V2 验收见 `acceptance/realtime-agent-v2.yaml`。

## Implementation status

| 面 | 状态 | 说明 |
|----|------|------|
| 设置 | `daemon_control` KV `realtime_voice_settings` | Lab 保存后立即生效，不必改 `.env`、不必重启 |
| 传输 | HTTP/SSE 与二进制 WS 已接通；ticket route 为 session owner 签发短时单次票据 | 浏览器不直连上游 |
| 上游 | OpenAI Realtime GA，兼容 `fish-realtime` | `GET /health`，`ws(s)://<relay-host>:8795/v1/realtime` |
| 音色 | 上游进程参数，不是 Lab 字段 | Lab 的 `voiceLabel` 只是界面标签 |

默认关闭。`enabled: false` 或地址为空时，daemon 不向上游建连。

## 1. 架构

```
麦克风 / 扬声器
  AudioWorklet + WebAudio（Lab）
        │  HTTP：开通话、推音频、控制、挂断（fallback）
        │  SSE：状态、音频分片、字幕、工具（fallback）
        │  二进制 WS：由 session-scoped ticket route 建立；断连后客户端按重连策略恢复或降级
        ▼
Next.js middleware（同源 /api/* 代理到 daemon）
        ▼
Daemon RealtimeVoiceBridgeManager
        │  WebSocket：OpenAI Realtime GA
        ▼
fish-realtime（或其它兼容上游）
```

双脑模式下，bridge 向实时模型注册五个网关工具：`inspect_goals`、`dispatch_agent_task`、`steer_or_cancel_goal`、`get_task_result`、`respond_approval`；目标变更监控和公告队列也运行在活动通话中。网关操作受当前会话主体范围约束，并对目标变更校验 revision、对派发去重。`respond_approval` 只接受当前范围内明确指定的待审批项；语音审批仅放行有限的只读工具，并排除机器绑定、`ar:` / `source-scope:` 标记、策略升级和高风险请求。当前 `canApproveByVoice` 未排除 `realtime-voice:` 幂等标记，因此没有落实“语音自身发起的审批不可由语音批准”的约束。

`compileVoiceBrainContext` 与 `media-context.ts` 提供上下文编译能力；活动 bridge 在 upstream 配置时调用该编译器，并向会话配置传递编译 instructions、seed messages 与有效工具名。语音工具执行采用四级策略：L0 只读、L1 受控编辑、L2 审批、L3 委派拒绝。`tool_search` 本身为 L0；搜索结果由 `searchableVoiceTool` 检查权限与 tier 并排除网关动作，每批最多 4 个、广告工具总数最多 24 个。该函数并未限制搜索挂载结果只能是 L0，只读边界不能仅由“搜索经过 tier 检查”推断。主 Agent 的 `toolsForTurn` 通过 `SourceLedger` / `sourceScopeVerdict` 执行来源权限裁决；realtime bridge 直接调用工具，不经过该 wrapper，不能宣称语音执行路径复用了此来源裁决。

Bridge 在语音输入路径发出用户转写 placeholder 与完成事件，并可走上游转写或本地捕获语音回退处理；不要求浏览器发起旁路 STT 请求。

HTTP/SSE 是兼容传输；浏览器优先请求 session-scoped WS ticket，失败时降级至 HTTP/SSE。ticket 默认 30 秒过期且只能消费一次；客户端 WS 断连后按指数退避策略重新取票，并受配置的 grace window 限制。服务端 WS 音频帧与写缓冲有 256 KiB 上限。SSE 设置 `X-Accel-Buffering: no`，但路由未检查 Node stream 写入背压返回值。ticket handler 以本地监听地址构建 `wsUrl`，使用 `x-forwarded-proto` 选择 ws/wss；当前源码尚未设置 `Cache-Control: no-store` 或校验 Origin。

Web console 提供通话 hook 与全局通话条实现（`use-realtime-voice.ts` / `RealtimeVoiceBar.tsx`）；目标与进展界面另有 Bot Goal SSE 客户端。跨视图保活/幽灵通话抑制是该 UI 的职责，不能据模块存在推断所有导航路径均已验收。

同一会话同时只有一路活动通话；新 `start` 会先挂断旧通话并关闭其上游 WebSocket。

握手：

1. 上游发 `session.created`。
2. 桥接回 `session.update`：人设 `instructions`、约定音频格式；`enableTools` 为真时附上安全只读工具定义。
3. 连接尚未就绪时，上行音频最多缓 25 帧，超出丢最旧的。
4. 之后每帧变成 `input_audio_buffer.append`。

上游 `session.update` 带当前 bridge 实际准备的 instructions/audio/tools。工具按四级策略分类，并在调用时重载会话权限和审批策略；主 Agent 的 `SourceLedger` 来源裁决没有经过 bridge 的直接工具执行路径。

音频格式（设置项 `audioFormat`）：

| 设置值 | 线上格式 |
|--------|----------|
| `pcm_24khz`（默认） | `{ "type": "audio/pcm", "rate": 24000 }`，单声道 PCM16 |
| `g711_ulaw_8khz` | `{ "type": "audio/pcmu" }` |

浏览器采集固定 24 kHz。选 G.711 时，客户端把 24 kHz PCM16 按 3:1 降到 8 kHz 再做 μ-law。播放端按 SSE 里的 `audioFormat` 解码。

## 2. Lab 配置与 `/health`

入口：Lab **设置 → 模型** 里的实时语音卡片（精简版与完整版通话条只在 `enabled` 后出现）。文案走 i18n `realtimeVoice.*`。

保存走 `PATCH /api/realtime-voice/settings`（管理员）。普通登录用户只能 `GET`。匿名拒绝。

| 字段 | 含义 |
|------|------|
| `enabled` | 总开关。关闭时不发起上游连接，界面隐藏通话入口 |
| `endpointUrl` | `ws://` 或 `wss://`，且 hostname 非空。关闭时允许空字符串。示例：`ws://<relay-host>:8795/v1/realtime` |
| `instructions` | 默认通话人设，最长 8000 字。单次通话还可再覆盖 |
| `audioFormat` | `pcm_24khz` 或 `g711_ulaw_8khz` |
| `enableTools` | 是否启用现有 bridge 工具暴露（默认开；实际执行有语音只读与审批过滤） |
| `persistTranscript` | 是否把助手说完的文字写入会话历史（默认开） |
| `voiceLabel` | 界面上的音色名称，默认 `Lydia (audio-book / Koto)`，最长 120 字。**不**传给上游，**不**切换 H20 音色 |
| `enableUserStt` | 可选 KV 布尔值；未设置时解析为 `true`；bridge 捕获语音并发出用户转写 placeholder/completion 事件 |
| `enableDualBrain` | 可选 KV 布尔值；未设置时解析为 `true`；控制四级策略、双脑网关工具和通话内目标/审批监控 |
| `enableWsTransport` | 可选 KV 布尔值；未设置时解析为 `true`；启用 WS ticket route，关闭时返回 HTTP/SSE fallback ticket |

未知字段会被拒绝。地址、人设、标签会 trim。

健康检查把已存的 WebSocket 地址换成同源 `/health`：

- `ws://<relay-host>:8795/v1/realtime` → `http://<relay-host>:8795/health`
- `wss://...` → `https://.../health`

| 接口 | 谁可以调 | 作用 |
|------|----------|------|
| `GET /api/realtime-voice/health` | 已登录 | 探测**已保存**地址 |
| `POST /api/realtime-voice/probe` | 管理员 | 探测请求体里的 `endpointUrl`（未保存也可测） |

返回 `health`：`ok`、`healthUrl`、`sessions`、`capacity`、`latencyMs`，失败时带 `error`。上游不可达只影响这次探测，不拖垮 daemon。

## 3. 通话行为

### 静音也要持续推流（320 ms 会话时钟）

`fish-realtime` 用**已经收到的输入音频时长**当会话时钟。停推（含静音、含用户点了静音）时钟就停，VAD 和轮次会卡住。

浏览器采集 worklet（`realtime-capture`）每 **80 ms** 送一帧：24 kHz 单声道 PCM16，**1920** 个采样。静音时仍按同一节拍送全零帧（`rms: 0`），保证上游大约每 **320 ms**（4 帧）时钟继续走。静音不是“停止上传”。

### 全双工插话

助手播放和用户采集同时进行。上游 `input_audio_buffer.speech_started` 时，客户端立刻 `interrupt()` 清空播放队列。用户点打断走 `control`，动作为 `cancel`，桥接发送 `response.cancel`。

| 动作 | 上游消息 |
|------|----------|
| `cancel` | `response.cancel` |
| `greet` | `response.create` |
| `prompt` + `text` | `conversation.item.create`（用户文本）再 `response.create`；可按设置落入会话历史 |
| `truncate` + `itemId` + `audioEndMs` | `conversation.item.truncate`（content index 0、毫秒取整）再 `response.cancel` |
| `context_sync` + `text` | 创建用户 `conversation.item`，不触发新响应；用于同步已写入文本聊天的内容 |

挂断、浏览器断开、进程收到 SIGTERM/SIGINT：立刻关上游 WebSocket、结束 SSE、清掉这路通话。

### 工具策略与双脑网关

启用工具后，先按会话可见性和权限筛选，再按四级策略判定；不是旧式 `readOnly || allowlist` 判断，也不能将 `needsApproval` 函数值当作恒为真：

- `L0_readonly`：明确只读目录（例如 `read_file`、`workspace_list`、记忆/历史/附件/产物读取、`tool_search`、`search_skills`、`load_skill` 与行情查询）。路径审批、权限模式等参数化策略仍生效。
- `L1_controlled_edit`：受控编辑，含 `write_file`、`edit_file`、`TodoWrite` 及五个语音网关动作；会话 `ask` 模式或既有审批策略仍可要求审批。
- `L2_approval`：显式需要审批的工具（例如 `bash`、`bg_run`、`work_evidence`、部分 Bot/Lab 管理工具）。审批条件从工具、权限模式、文件路径和现有审批策略综合判断；获批由现有 approvals 流程完成。
- `L3_delegate`：`claude_code`、`codex_exec`、`cursor_agent`、`bot_delegate`、`goal_stack`。直接通过语音工具执行被拒绝；应使用受控双脑网关派发目标。

特别阻断集是上述 L3 工具；名称分级优先于 `sideEffectLevel: none`，不能把 `goal_stack` / `bot_delegate` 伪装成只读。其他未分类工具默认 L2，不自动放行。L0 可按需搜索：`tool_search` 命中的工具须经同一权限与 tier 检查后才热挂载；单次热挂载上限 4，已有会话工具预算亦有限。模型收到精简口语摘要，聊天流保留完整脱敏工具输出。

双脑模式下 bridge 向实时模型注册 `inspect_goals`、`dispatch_agent_task`、`steer_or_cancel_goal`、`get_task_result`、`respond_approval`。操作受当前会话主体范围约束，目标动作校验 revision，派发请求去重。`respond_approval` 只能处理显式指定、属于当前会话的待审批项；语音只可批准有限只读工具，语音自身发起的审批、变更型或策略升级审批必须由用户在审批卡确认。

工具结果通过 `conversation.item.create`（`function_call_output`）送回上游。无需额外发 `response.create`，由 `fish-realtime` 恢复回复。

### 双向聊天与字幕落库

活动 bridge 发出用户转写 placeholder 与完成事件，转写来自上游事件或捕获语音处理；无需浏览器发起独立 STT 请求。助手完成的转写在 `persistTranscript` 开启且非空时，以 `realtime-voice:<callId>:<itemId>` 幂等落库，流式字幕另经事件送达。

### HTTP、SSE 与二进制 WebSocket

Session HTTP 路由均经 session owner 检查；Bot goals SSE 使用现有 Bot/Session scope。HTTP 音频最大 256 KiB，base64 payload；SSE 使用 `X-Accel-Buffering: no` 与 keepalive。

| 方法 | 路径 | 当前契约 |
|------|------|------|
| `POST` | `/api/sessions/:id/realtime-voice/start` | `201`：`callId`、`sessionId`、`audioFormat`、`voiceLabel` |
| `POST` | `/api/sessions/:id/realtime-voice/:callId/ws-ticket` | session owner 校验后签发短时单次 `{ callId, ticket, wsUrl, expiresAt, transport: 'ws' }`，HTTP 201；WS 关闭时返回空 ticket 的 `transport: 'http_sse'`，HTTP 200。当前 ticket response 没有 `Cache-Control: no-store`；`wsUrl` 使用本地 listener host 与 `x-forwarded-proto` scheme，且 ticket route/WS upgrade 均未校验 Origin。 |
| `GET` | `/api/sessions/:id/realtime-voice/:callId/events` | SSE，先发 `voice_state` |
| `POST` | `/api/sessions/:id/realtime-voice/:callId/audio` | `{ audio }` base64 PCM16/PCMU，最大 256 KiB |
| `POST` | `/api/sessions/:id/realtime-voice/:callId/control` | `cancel`、`greet`、`prompt`、`truncate`、`context_sync`；字段校验及上游映射见全双工插话 |
| `DELETE` | `/api/sessions/:id/realtime-voice/:callId` | 挂断 |
| `GET` | `/api/bots/:id/goals/events?sessionId=...` | `goals_snapshot` 初始快照及 `goals_changed` 变化；SSE keepalive 20 秒，状态以 400 ms 周期检查 |

WebSocket 接入点 `GET /ws/realtime-voice?callId=...&ticket=...`。ticket 绑定 call/session/user（如果有），默认 30 秒过期、仅可消费一次。每个客户端二进制音频帧含 4 字节头：`frameType=1`、format flag（`0` PCM24k / `1` G.711）、16 位序号，后续为音频；帧与重组消息上限 256 KiB，非法头/类型/格式会被拒绝。服务端音频帧 type 为 `2`，格式和序号随帧传送；响应归属 `responseId` / `itemId` 经 `audio_delta` SSE/JSON 事件传递，不含于 WS 二进制帧头。文本帧承载 JSON 控制，服务端以 JSON 文本发送其它事件。WS 慢消费者写缓冲超过 256 KiB 会关闭或丢弃音频并上报 `droppedFrames`；HTTP fallback 限制队列长度并记录丢帧。SSE 设置 `X-Accel-Buffering: no`，但当前没有检查 `response.write()` 背压返回值。断连后客户端按退避策略重连，grace window 默认为 8 秒。

Daemon route/bridge 当前实现 `cancel`、`greet`、`prompt`、`truncate`、`context_sync` 五种动作，HTTP 和 WS 共用参数校验及 bridge dispatch。任务要求的 `playout_drained` 尚未出现在 daemon control parser/bridge；浏览器 `RealtimeVoiceControlAction` 类型目前只列出 `cancel`、`greet`、`prompt`。

共享 `RealtimeVoiceSseEvent` 类型定义了 15 种事件：`voice_state`、`audio_delta`、`transcript_delta`、`transcript_done`、`user_transcript_placeholder`、`user_transcript_done`、`speech_started`、`speech_stopped`、`tool_call`、`approval_required`、`goal_update`、`announcement`、`transport_state`、`response_done`、`error`。bridge 在相应上游事件、工具执行、通话监控或传输状态变化时发出对应事件；`goals_snapshot` / `goals_changed` 是独立 Bot Goal SSE 事件。

活动 bridge 使用 `realtime-voice-floor.ts` 的 `approval > terminal > pending_review > milestone` 优先级安排通话公告。Web console 的跨视图保活和幽灵通话抑制由通话 hook 与全局通话条负责。

## 4. H20：切换 fish-realtime 音色

音色在 **H20 上的 fish-realtime 进程**里，不在 Lab，也不在 `session.update`。Lab 的 `voiceLabel` 只用来显示，例如 `Lydia (audio-book / Koto)`（audio-book / Koto 预设女声）。换音色必须在上游改参考音频并重载 duplex。

参考音频是一对同名文件：

- `<voice>.wav`：克隆用的参考录音
- `<voice>.txt`：与 wav **同目录、同主文件名**，内容是这段录音的逐字稿

只把 wav 路径传给 duplex 进程：

在 H20 上只重载 duplex（实时 WebSocket 前端），把 `--voice` 指到 wav。语言模型和声码器等 GPU 后端保持运行，不要重启。启动命令以该机现有 duplex 单元为准，参数形如：

```text
--voice /path/to/voices/<voice>.wav
```

进程会读取旁边的 `/path/to/voices/<voice>.txt`。缺 txt、或 txt 与录音对不上，克隆会偏。

重载完成后：

1. `GET http://<relay-host>:8795/health`（或对应的 `https`）应返回，并带当前会话数与容量。
2. 在 Lab 里对已保存地址再探一次活。
3. 新通话才会用新音色。已经连着的通话仍是重载前的进程，挂断重开。

对外地址用中继占位：`ws://<relay-host>:8795/v1/realtime`。不要把内网 IP、密钥写进仓库或本文。

## 开发者索引

| 模块 | 路径 |
|------|------|
| 类型与 KV 读写 | `packages/core/src/realtime-voice/` |
| WebSocket 桥 | `apps/daemon/src/realtime-voice-bridge.ts` |
| HTTP/SSE | `apps/daemon/src/routes/realtime-voice.ts` |
| 采集 worklet | `apps/web-console/public/realtime-capture-worklet.js` |
| 编解码与播放队列 | `apps/web-console/lib/realtime-voice-audio.ts` |
| Lab API 客户端 | `apps/web-console/lib/realtime-voice.ts` |

桥接生命周期挂在 `realtimeVoiceRoutes(runtime)` 上（含空闲回收与 SIGTERM/SIGINT）。不要为了这项能力去改 `apps/daemon/src/server.ts`。
