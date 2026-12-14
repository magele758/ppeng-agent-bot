# @mage-ai-lab/agent-loop

可嵌入的 Agent 循环：装配一轮对话、调用一个工具、拿到折叠后的消息。

```bash
npm install @mage-ai-lab/agent-loop
```

Bot 模式不在这个包里（它在 daemon / RawAgentRuntime 上）。

契约说明与本仓库 `skills/agent-loop/SKILL.md` 相同，装好后读 `node_modules/@mage-ai-lab/agent-loop/SKILL.md`。

## 五分钟上手

`createAssembledLoop({ preset })` 组装循环。`createHandle(sessionId)` 只在 `full` 和 `max` 上提供。下面注册一个工具，再 `run()` 一轮。

```ts quickstart
import { createAssembledLoop, OpenAiChatAdapter } from '@mage-ai-lab/agent-loop';
import { createDefaultMemoryStore, DEFAULT_EMBED_AGENT } from '@mage-ai-lab/agent-loop/mini';

const apiKey = process.env.OPENAI_API_KEY;
if (!apiKey) throw new Error('Set OPENAI_API_KEY');

const { store, surface } = createDefaultMemoryStore({ agent: DEFAULT_EMBED_AGENT });
const session = surface.createSession({
  title: 'weather',
  mode: 'chat',
  agentId: DEFAULT_EMBED_AGENT.id,
});
surface.appendMessage(session.id, 'user', [
  { type: 'text', text: 'What is the weather in Shanghai?' },
]);

const loop = await createAssembledLoop({
  preset: 'full',
  io: {
    store,
    model: new OpenAiChatAdapter({
      apiKey,
      baseUrl: process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
      model: process.env.OPENAI_MODEL ?? 'gpt-4o',
      useJsonMode: false,
    }),
    tools: [
      {
        name: 'fetch_weather',
        description: 'Query weather for a city',
        inputSchema: {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
        },
        approvalMode: 'never',
        sideEffectLevel: 'none',
        execute: async (_ctx, args) => ({
          ok: true,
          content: `${String(args.city)}: Sunny, 22°C`,
        }),
      },
    ],
  },
});

if (!loop.createHandle) throw new Error('createHandle requires preset full or max');
const handle = loop.createHandle(session.id);
await handle.run();
console.log(await handle.fold());
```

## 浏览器 / 扩展

只导入 mini。不要把 `.`、`./full`、`./max` 打进浏览器包，它们会带上 Node 内置模块。

```js
import { createMiniAssembledLoop } from '@mage-ai-lab/agent-loop/mini';
```

### Native media input

Import `readMediaFile` from `@mage-ai-lab/agent-loop/model` to turn an authorized local image, audio or video file into a `MediaPart`, then append it alongside text in a user message. The original bytes go to the model without transcription or frame extraction. For asset-backed messages, inject `io.resolveMediaDataUrl(part, sessionId, signal)`.

`OpenAICompatibleAdapter({ ...connection, useJsonMode: false, mediaProfile: 'qwen-omni' })` enables the Qwen-Omni Chat Completions dialect (images, audio and video). The default `openai` profile supports images and WAV/MP3 audio; Responses and Anthropic support images only in this SDK. Unsupported media fails before HTTP. `readMediaFile` defaults to 6 MiB per file; provider limits still apply. See [SDK skill](SKILL.md#原生图片音频视频文件输入) for the full example, supported formats and asset/security contract.

### Trajectory Handoff & Pattern B isolation

The root entrypoint exports Trajectory Handoff v2.3 primitives (default-off capability-tier config parser, state machine, immutable plan revisions, single tool gate, crash-conserving recovery, and parent budget ledger). The dedicated subpath `@mage-ai-lab/agent-loop/pattern-b` exports fail-closed write-boundary isolation primitives for trusted Swarm hosts (`PATTERN_B_PRODUCTION_ENTRY = 'closed'`). See [SDK skill](SKILL.md#trajectory-handoff-v23-与-pattern-b-隔离) for contracts and invariants.

### Recovery, repeat guard, and safe JSON

Import loop-guard snapshots and bounded JSON helpers from `@mage-ai-lab/agent-loop/recovery`. `LoopConfig.repeatGuard` (`weak` | `all` | `off`) overrides saved `loop_settings.repeatGuard`. `adapter.modelName` falls back to `loopConfig.modelName` when classifying the model tier. `SessionLoopGuard.exportSnapshot()` / `restoreSnapshot()` persist domain epochs, round history, failure streaks, and lookup tails; durable kernels store that object as `loopGuardSnapshot`. Archive preview wrappers normalize random `art-…` handles so identical business content still counts as a repeat. `safeCanonicalJson`, `safeJsonStringify`, and `boundJsonDepth` serialize deep, cyclic, BigInt, and `__proto__` values without throwing. See [SDK skill](SKILL.md) for the full contract.
