# 多模态上下文管理与五层缓存架构（图片 · 音频 · 视频）

本文档定义 `ppeng-agent-core` 与 `@ppeng/agent-loop` 接入图片优化、音频双轨、视频双轨及 Gemini 原生协议后的**上下文生命周期管理**与**五层缓存方案**，确保多轮长会话既不撑爆上下文窗口，也不打碎上游 Prompt KV-Cache，同时避免重复转写（STT）、重复抽帧（ffmpeg）和重复缩放（sharp）。

---

## 一、核心设计原则

1. **存储真源与请求视图彻底分离（借鉴 `openai/codex`）**：
   - 数据库 `session_messages` 永远只保存轻量资产引用（`ImagePart` / `AudioPart` / `VideoPart`，仅含 `assetId` 与元数据，不把大块 base64 写进历史消息表）。
   - 任何模型能力裁剪、双轨降级（STT/ffmpeg）、滞回淘汰都在**单次请求投影视图（request projection）**中完成，**绝不篡改已落库的历史消息**；切换模型（如从纯文本切到 Omni/Gemini）后可无损重新投影。
2. **保护上游 Prompt KV-Cache 前缀稳定性（借鉴 `xai-org/grok-build`）**：
   - 在低于高水位（`contextMediaHighWaterBytes`）时，**绝不逐轮改动早期轮次的媒体内容**，保持序列化前缀字节级一致以最大化 Prompt Cache 命中率。
   - 派生结果（STT 文本、视频关键帧 ID、时间轴）按内容哈希（SHA-256）确定性缓存，并锚定在原始消息轮次内，避免轮次 2..N 漂移导致前缀失效。
3. **守住 `@ppeng/agent-loop` `mini` 零 Node 静态依赖边界**：
   - 纯函数策略（时长感知 token 估算、滞回预算投影、协议线缆编码）留在 `packages/agent-loop`。
   - 涉及磁盘、SQLite、`sharp`、`ffmpeg`/`ffprobe`、STT HTTP、Gemini Files API 的读写全部留在 `packages/core` 宿主层。

---

## 二、五层缓存体系

```mermaid
flowchart LR
  L5["L5 浏览器/HTTP 缓存 (ETag + 304 + Range 206 流式播放)"]
  L4["L4 远端文件句柄缓存 (Gemini Files API 48h TTL)"]
  L3["L3 视图构建内存缓存 (prepareTurnInput viewCacheTag)"]
  L2["L2 内容寻址派生缓存 (SQLite media_derivations + 2GiB LRU 磁盘)"]
  L1["L1 上游模型 Prompt KV-Cache (滞回水位 + 确定性前缀 + promptCacheKey)"]
  L5 --> L2 --> L3 --> L1
  L2 --> L4 --> L1
```

### L1 · 上游模型 Prompt KV-Cache 保护（滞回淘汰策略）

- **问题**：如果每加一轮就把旧图片/旧音频逐个移出或改写位置，上游（OpenAI / Anthropic / Gemini / Grok）的前缀 KV-Cache 会每轮 100% 失效。
- **方案**：
  - 引入可配置滞回双阈值（Lab「媒体处理」KV 配置）：
    - `contextMediaHighWaterBytes`（默认 `16 MiB`）
    - `contextMediaLowWaterBytes`（默认 `8 MiB`）
    - `hotAudioTurns`（默认 `2`）、`hotVideoTurns`（默认 `1`）
  - **未触及高水位**：历史轮的在线媒体原样保留，序列化前缀零抖动。
  - **触及高水位 / 超过热轮数**：一次性按**最老优先**批量折叠到 `lowWater` 以下，把淘汰轮次替换为**确定性防幻觉占位文本**：
    - 图片：`[archived image <id> — omitted from active context; do not fabricate visual details, inspect via vision_analyze if needed]`
    - 音频（有缓存转写）：`[archived audio <id> (<mm:ss>): <cached transcript>]`
    - 音频（无转写）：`[archived audio <id> (<mm:ss>) — omitted from active context; do not fabricate audio content]`
    - 视频（有缓存时间轴）：`[archived video <id> (<mm:ss>): <timeline summary + contact sheet ref>]`
    - 视频（无派生）：`[archived video <id> (<mm:ss>) — omitted from active context; do not fabricate video content]`
  - 发生批量淘汰时，自然引起 `viewCacheTag` 变化，随后进入新的稳定前缀平台期。

### L2 · 内容寻址派生缓存（`media_derivations` + LRU 磁盘池）

SQLite 辅助表 `media_derivations`（通过 `ensureAuxSchemas` 幂等初始化）按 `(sha256, kind, variant_key)` 索引：

| `kind` | 缓存键 `variant_key` | 缓存内容 | 避免的重复开销 |
|---|---|---|---|
| `image_normalized` | `dim=<maxDim>:bytes=<maxBytes>` | `sharp` 缩放+去坏块后的规范化图相对路径与宽高 | 每轮重复 `sharp` 解码/缩放与毒图校验 |
| `audio_stt` | `stt:<providerKey>:<model>:<lang>` | 转写文本、`segments[{startSec,endSec,text}]`、`durationMs` | 重试/多轮/切模型重复调用 Whisper 产生费用与延迟 |
| `video_bundle` | `video:frames=<n>:audio=<0\|1>` | `ffprobe` 元数据、封面图 `posterImageAssetId`、关键帧 `imageAssetId[]`、音轨 STT | 重复调用 `ffmpeg`/`ffprobe` 与音轨转写 |
| `gemini_file` | `gemini:<apiKeyFingerprint>` | `fileUri`、`fileName`、`mimeType`、`expiresAt`（48h - 5min 安全缓冲） | 重复上传大音视频到 Gemini Files API |

- **淘汰与安全**：
  - 每次命中更新 `last_accessed_at`。
  - 磁盘占用计入现有会话派生缓存上限 `attachmentDerivedMaxBytesPerSession`（默认 `2 GiB`）与冷过期天数（`retentionDays`），按 LRU 清理过期/超额派生文件；删除物理文件前校验引用计数，避免破坏分叉子会话。

### L3 · 宿主视图构建缓存（`prepareViewCacheTag`）

- `packages/core/src/runtime/l5-bindings.ts` 的 `prepareViewCacheTag` 原先仅追踪 `imageWarmContactAssetId` 与图片留存状态。
- 升级后将以下指纹一并纳入 `viewCacheTag`：
  1. 活跃模型标识 + `inputModalities` + `mediaProfile` + `providerKind`
  2. `media_settings.updatedAt`
  3. 现有图片留存与 `imageWarmContactAssetId`
  4. 本会话关联音频/视频的最新派生缓存版本号（`mediaDerivationRevision`）
- 保证：同一模型连续对话 100% 命中 `prepareTurnInput` 视图缓存；一旦用户切模型、修改媒体配置或新转写/抽帧落库，立刻失效重算，绝不返回陈旧视图。

### L4 · 供应商远端文件缓存（Gemini Files API）

- 当使用 `kind: 'gemini-native'` 且媒体字节超过 `geminiInlineMaxBytes`（默认 `12 MiB`）时，宿主通过 `POST /upload/v1beta/files` 上传一次并写入 `media_derivations(kind='gemini_file')`。
- `resolveMediaDataUrl` 返回 `fileUri`（`https://generativelanguage.googleapis.com/v1beta/files/...`），`GeminiNativeAdapter` 编码为 `file_data: { file_uri, mime_type }`；未过期前跨轮零重复上传，过期自动重传或按需降级。

### L5 · 浏览器与 HTTP 传输缓存（Range 206 + ETag）

- `GET /api/sessions/:id/attachments/:attachmentId` 与 `GET /api/sessions/:id/images/:assetId`：
  - 携带 `ETag: "<sha256>"`、`Cache-Control: private, max-age=86400, immutable`、`Accept-Ranges: bytes`；
  - 命中 `If-None-Match` 返回 `304 Not Modified`；
  - 带 `Range: bytes=start-end` 返回 `206 Partial Content` + `Content-Range` + `fs.createReadStream(path, { start, end })`，500MB 视频拖动播放零整包内存加载。

---

## 三、分模态上下文生命周期与 Compaction

| 阶段 | 图片 (`ImagePart`) | 音频 (`AudioPart`) | 视频 (`VideoPart`) |
|---|---|---|---|
| **Token 估算** | 1200 tok（冷图 ~13 tok） | 有 `durationMs`：`clamp(ceil(sec × 32), 300, 120_000)`；未知：3000 tok | 有 `durationMs`：`clamp(ceil(sec × 256), 2000, 200_000)`；未知：10000 tok |
| **热层（Hot）** | 最近 `hotLimit`（默认 3）张原图，发前经 L2 规范化 | 最近 `hotAudioTurns` 轮（原生直通）或锚定 STT 文本 | 最近 `hotVideoTurns` 轮原生 `video_url`/`file_data`，或 `ffmpeg` 关键帧进图片热层 + 音轨时间轴 |
| **温层（Warm）** | 超出热图上限的老图由 `sharp` 拼成 `contact_sheet` 注入并带 `imageVisualSummary` | 原生音频超预算/超轮次后退化为缓存 STT 文本 | 原生视频退化为关键帧 `contact_sheet` + 时间轴摘要 |
| **冷层（Cold）** | `[archived image <id>]`（30 天后清盘） | `[archived audio <id> <dur> ...]` | `[archived video <id> <dur> ...]` |
| **Compaction 摘要** | 仅写入 `[image <id> tier=...]` | 仅写入 `[audio <id> <dur>]`（不送原始音频给纯文本摘要器） | 仅写入 `[video <id> <dur>]`（不送原始视频给纯文本摘要器） |
| **引用回复 & Fork** | `reply-quote` 单次按热图投影；`fork` 复制元数据引用 | `reply-quote` 单次重投影音频/转写；`fork` 复制 `AudioPart` 引用（不含 base64） | `reply-quote` 单次重投影视频/时间轴；`fork` 复制 `VideoPart` 引用（不含 base64） |

---

## 四、配置面（全走 Lab KV，无新增 `RAW_AGENT_*` 开关）

全部参数集中持久化在 `daemon_control` KV `media_settings`（接口 `GET/PATCH /api/media/settings`）与 `model_providers`（`inputModalities`、`mediaProfile`、`kind: 'gemini-native'`），在 Lab「设置 → 模型 → 媒体处理与缓存」修改后立即生效。
