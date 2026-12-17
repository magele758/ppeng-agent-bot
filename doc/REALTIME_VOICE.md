# 实时语音（OpenAI Realtime GA / fish-realtime）

全双工语音通话。浏览器只和本机 Lab 说话；daemon 再连上游 WebSocket。配置走 Lab，**不新增** `RAW_AGENT_*` 环境变量。

冻结契约见 [`REALTIME_VOICE_CONTRACT.md`](REALTIME_VOICE_CONTRACT.md)。验收见 `acceptance/realtime-voice.yaml`。

## Implementation status

| 面 | 状态 | 说明 |
|----|------|------|
| 设置 | `daemon_control` KV `realtime_voice_settings` | Lab 保存后立即生效，不必改 `.env`、不必重启 |
| 传输 | HTTP + SSE ↔ daemon WebSocket | 浏览器不直连上游 |
| 上游 | OpenAI Realtime GA，兼容 `fish-realtime` | `GET /health`，`ws(s)://<relay-host>:8795/v1/realtime` |
| 音色 | 上游进程参数，不是 Lab 字段 | Lab 的 `voiceLabel` 只是界面标签 |

默认关闭。`enabled: false` 或地址为空时，daemon 不向上游建连。

## 1. 架构

```
麦克风 / 扬声器
  AudioWorklet + WebAudio（Lab）
        │  HTTP：开通话、推音频、控制、挂断
        │  SSE：状态、音频分片、字幕、工具
        ▼
Next.js middleware（同源 /api/* 代理到 daemon）
        ▼
Daemon RealtimeVoiceBridgeManager
        │  WebSocket：OpenAI Realtime GA
        ▼
fish-realtime（或其它兼容上游）
```

一条会话同时只有一路通话。再次 `start` 会先挂断该会话上一路，并关掉上游 WebSocket，避免占着并发槽。

握手：

1. 上游发 `session.created`。
2. 桥接回 `session.update`：人设 `instructions`、约定音频格式；`enableTools` 为真时附上安全只读工具定义。
3. 连接尚未就绪时，上行音频最多缓 25 帧，超出丢最旧的。
4. 之后每帧变成 `input_audio_buffer.append`。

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
| `enableTools` | 是否把安全只读工具交给实时模型（默认开） |
| `persistTranscript` | 是否把助手说完的文字写入会话历史（默认开） |
| `voiceLabel` | 界面上的音色名称，默认 `Lydia (audio-book / Koto)`，最长 120 字。**不**传给上游，**不**切换 H20 音色 |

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
| `prompt` + `text` | `conversation.item.create`（用户文本）再 `response.create` |

挂断、浏览器断开、进程收到 SIGTERM/SIGINT：立刻关上游 WebSocket、结束 SSE、清掉这路通话。

### 安全只读工具

`enableTools` 打开后，只执行同时满足下面条件的工具：当前会话可用，且（`readOnly === true`，或在只读白名单内），且 `needsApproval` 不为真。

白名单：`memory_get`、`memory_search`、`read_file`、`glob_files`、`grep_files`、`list_files`、`read_chat_attachment`、`search_chat_attachment`、`quote_get`、`fundamentals_get`、`news_search`。

工具结果用 `conversation.item.create`（`function_call_output`）送回。**不要**再发 `response.create`：`fish-realtime` 收到输出后会自己继续说。未授权或非只读工具不执行，只回一条错误 JSON。

### 字幕落库

`persistTranscript` 为真，且 `response.output_audio_transcript.done` 的文字 trim 后非空时，写入该会话的 assistant 消息。幂等键：`realtime-voice:<callId>:<itemId>`。同一键不重复落库。流式字幕只走 SSE，不逐字入库。

### 会话接口（均校验会话归属）

| 方法 | 路径 | 结果 |
|------|------|------|
| `POST` | `/api/sessions/:id/realtime-voice/start` | `201`：`callId`、`sessionId`、`audioFormat`、`voiceLabel`。未开启或没有地址则 `400` |
| `GET` | `.../:callId/events` | SSE。马上先推一条 `voice_state` |
| `POST` | `.../:callId/audio` | body `{ audio }` 为 base64 PCM16/PCMU，最大 256 KB |
| `POST` | `.../:callId/control` | `{ action: cancel \| greet \| prompt, text? }` |
| `DELETE` | `.../:callId` | 挂断 |

非本会话用户不能 start / 订阅 / 推音频 / 控制 / 挂断。

SSE 事件：`voice_state`、`audio_delta`、`transcript_delta`、`transcript_done`、`speech_started`、`speech_stopped`、`tool_call`、`response_done`、`error`。`speech_started` → 听；`response.created` → 说；`response.done` → 回到听。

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
