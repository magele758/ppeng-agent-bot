---
name: agent-loop
description: Embeddable agent loop core SDK (@ppeng/agent-loop / @mage-ai-lab/agent-loop) providing turn kernel, model adapters, streaming watchdogs, loop guards, session state, and assembly presets (mini, normal, full, max). Use when: (1) Integrating or embedding the agent loop into an application or service, (2) Developing, modifying, or testing packages/agent-loop, (3) Assembling an agent loop using createAssembledLoop or createMiniAssembledLoop, (4) Managing mid-run steering, step-level control, or event folding via AgentLoopHandle, (5) Adding or configuring loop modules, watchdogs, or model adapters.
---

# @ppeng/agent-loop SDK 指南

`@ppeng/agent-loop`（公开发布名 `@mage-ai-lab/agent-loop`）是无外部服务端依赖的可嵌入 Agent 循环内核，提供**单轮 Turn 推进、模型适配器调用、流式退化守卫（Watchdog）、故障自愈与人工审批（HITL）、以及会话步进转向（Steering）**。

Bot 模式不在这个包里（它在 daemon / RawAgentRuntime 上）。

源码目录：`packages/agent-loop`。外部项目读 `node_modules/@mage-ai-lab/agent-loop/SKILL.md`（与本文件相同）。

---

### 历史思考与正文分离

Chat Completions 与 Responses 的历史回放只发送 `text` 和工具调用/结果，不把持久化的 `reasoning` 拼入助手 `content` / `output_text`。只有思考而没有正文和工具的旧消息不制造空回复；含工具的消息保持调用与结果配对。原历史、当前响应中的思考、正文和合法重复句均保留，不做按文字相同的去重。Responses 不再生成 `[Earlier reasoning]` 正文前缀。既有 reasoning-only 当前结果的内核提升回退保持不变。

### 本会话同类允许

`session.metadata.sessionToolGrants` 是 `{ toolName, isolation }[]`，只对当前会话生效。`checkToolApprovals` 对工具名和隔离档位都相同、且这一次精确调用没有被拒绝过的操作，不再新建审批卡。隔离档位由 `isolationModeOf` 归一：`bash` / `bg_run` / `work_evidence` 省略或 `auto` 为 `auto`，`os`、`direct`、`remote`、`container` 各自独立，其它工具为 `unspecified`。拒绝仍然有效。撤销是从该数组去掉对应条目。没有新的环境变量。

## 1. 装配档位与分层规范

SDK 提供 4 个组装档位（高档位包含所有低档位模块）：

| 档位 | 运行平台 | 模块包含 | 入口子路径 |
|:---|:---|:---|:---|
| **`mini`** | 浏览器 / WebWorker / 插件 / Node | **纯静态、零 Node 内置依赖**。含 kernel、内存 store、故障恢复、HITL 门闩、上下文打包。 | `@ppeng/agent-loop/mini` |
| **`normal`** | Node.js | + 默认工具循环、权限模式、脏输入拦截、内存补偿、模型适配器、自动微压缩。 | `@ppeng/agent-loop/normal` |
| **`full`** | Node.js | + 审计事件流（event-log/stepTx）、working-log、富文本视图裁剪（prepare-view）、上下文附录、L4 句柄。 | `@ppeng/agent-loop/full` |
| **`max`** | Node.js (产品默认) | + PTC（动态代码编排/vm）、Shell 策略守护、超长工具结果拦截归档（guardian）、Vault/OTel/CBOM。 | `@ppeng/agent-loop/max` |

> 完整 28 个模块矩阵与 `AssembledLoopIo` 注入端口定义见 [modules-and-ports.md](references/modules-and-ports.md)。

### 开发者红线（Hard Constraints）

- `LoopConfig.unchangedLookupTools` 可指定只读查询工具，默认空列表。启用恢复保护时，连续三轮单独执行同一查询、参数和成功结果相同，会触发恢复流程，默认宽限一次。未变的多槽 lookup 交替（A、B、A 后再 B，且两边都已各见过至少两次相同结果）同样触发。该保护独立于通用 `repeatGuard` 档位。
- **插话与工具取消分离**：`tool_launch` 只提早消费/落地 inbox，不再合成 skipped 工具结果，也不跳过整波工具。普通插话不触发产品 HITL steer latch。宿主可通过 `ToolLoopHost.toolExecutionScope(call, context)` 为每次调用提供独立 context/abortSignal 与 release 回调；release 必须在完成/失败时执行。信号 reason 的 `code: TOOL_CANCELLED_BY_STEER` 表示选择性取消，结果带 `metadata.cancelledBySteer` 且不触发同波成功工具的补偿。全会话 abort 语义不变，取消不保证撤销外部副作用。
- **即时落地与模型送达**：产品可在 next-step 入队时按 receipt key 立即 append 消息，并保留 inbox 到下一模型边界消费。`applyClaimedInbox` 在相同 key/role/parts/replyTo 已可见时不重复 append/hide，保持消息 ID、序号和 UI 位置；未提供 foldMessages 的宿主保留原行为。显式 next-run 队列与并行子任务保留原语义。
- **结束前接收转向**：模型返回无工具的正常结束轮，在等待 steering 子任务结束后再次消费 `next-step` inbox；若有新输入，按原 writerRunId 写入并进入下一轮，而不提前调用完成回调。`next-run` 保留到下一次运行，既有轮数/取消/预算上限仍生效。
- **消息引用指针**：`SessionMessage.replyTo` 可选，形状为 `{ messageId, botId?, excerpt }`。`excerpt` 最多 120 个字符，只作展示摘录。循环层不把被引用的完整正文写进新消息；宿主按 `messageId` 读取原来的 Bot 回复。`SurfaceWriteOpts.replyTo` 随 append 进入 surface，fold 后仍留在消息上。
- **Steer 引用元数据**：`EnqueueSteerOptions.replyTo?: MessageReplyTo` 与 `InboxItem.replyTo` 保留短引用指针；SQLite inbox 使用 `reply_to_json` 列并兼容旧表，内存 inbox、编辑、claim/apply 同样保留。宿主必须在接收入队前核对源消息属于可访问的对话且作者为助手；SDK 不抓取正文。产品宿主在两套内核共同的 model-view 阶段按原消息 ID 加载全文，并保持共享上下文可见性限制。当前产品的引用 steer 仅进入父对话，parallel-subagent 组合显式拒绝，不能静默丢弃引用。
- **附件入口退役边界**：Lab 消息框拖拽入口已退役；SDK 的附件上下文、inbox 持久化/编辑/消费及 overflow 围栏契约继续有效，相关测试保留，不依赖已退役的 UI 验收标签。
- **Steer 附件上下文**：`EnqueueSteerOptions.contextParts?: TextPart[]` 接收宿主已规范化并加不可信内容围栏的附件文本及展示元数据；SQLite inbox 使用 `session_inbox.context_parts_json` 列，独立 `StepInboxStore` 在首次写入时兼容升级旧表，core 则通过版本迁移升级。显式开启 inbox overflow summarize 策略时，旧项按既有有损摘要策略保留用户文字及有界附件名称/正文摘录；总摘要仍限制 2400 字符，附件摘录在截断后加完整不可信内容围栏，重复折叠也保留信任边界。inbox 编辑只改用户文字，claim/apply 与 tool-launch drain 保留 contextParts，内存 store 同样支持；不得将未经验证的 HTTP parts 直接传入此端口。
- **Mini 纯净性**：`src/mini.ts` 及其依赖链路中**绝对禁止引入任何 Node 内置模块**（`node:fs`、`node:sqlite`、`node:child_process`、`node:vm` 等）。所有 Node 重模块必须标记 `nodeOnly: true` 并使用动态 `import()` 加载。
- `src/model/gemini-adapter.ts`、`src/model/media-content.ts`、`src/model/token-estimate.ts` 与 `src/turn/media-budget.ts` 保持无静态 `node:` import，并且不接入 `src/mini.ts`。
- **类型单一切实来源（SSOT）**：循环层的类型以 `src/types.ts` 为唯一真源，上层（如 `packages/core`）只做 re-export，禁止重复声明导致类型分叉。
- **后台流式宿主**：轮内复读保护只包裹 `runTurnWithRetries` 的流式路径。宿主应在后台启动时也连接 `onModelStreamChunk`（可没有外部消费者），再把后加入的观察者接到同一 dispatcher；不要根据“启动时有没有网页”决定是否给回调。显式关闭流式或 adapter 没有 `runTurnStream` 时仍用原非流式路径，无法获得逐 token 中断保护。JSON 来源不可用缓存的信号、writer 隔离及有界回收由 SDK 直接集成测试覆盖，不依赖 core 转译测试的覆盖率。
- **Watchdog 守卫正交性**：轮内复读（repetition）与思考空转（reasoning-spin）Watchdog 统一包裹在 `runtime/tool-loop.ts` 的 `runTurnWithRetries` 外层，**严禁将 Watchdog 逻辑塞进各具体的 ModelAdapter 中**。复读中止抛出的 `RepetitionLoopAbortError` 可带第二参 `sample`（已累计的流文本），供轨迹记下复读内容；省略时 `sample` 为空串。
- **复读看门狗开关**：默认开启。唯一解析函数是 `repetitionWatchdogEnabled(env)`，`runTurnWithRetries` 的流式路径调用它。`RAW_AGENT_STREAM_WATCHDOG` 优先于旧名 `REPETITION_WATCHDOG_ENABLED`；两个名字都有非空值时只看前者。任一名字被显式设为 `0` / `false` / `off` / `no` 即关闭，空字符串视为未设置，其它显式值保持开启。阈值仍是 `RAW_AGENT_STREAM_WATCHDOG_WINDOW` / `_MIN_LEN` / `_CHAR_RUN` / `_MAX_NGRAM` / `_NGRAM_RATIO` / `_NGRAM_MIN_REPEATS`。
  - 长句检测保留短重复规则，另外检查最近 32768 个 UTF-16 代码单元中的最多 256 个完整长句或行；至少 32 个长单元、同单元至少 8 次且覆盖近期字符 80% 才触发。流式长检查每新增至少 256 字符运行一次，代码围栏、表格和常见代码行不计为长重复证据。这是有界启发式，更分散或不完整的循环仍可能漏检。
- **保存身份通知**：`assistant_saved` 只能在对应助手消息持久提交后发送。正常模型步骤保持 append → `commitStep` → 通知；截断续写、思考空转及重复中止时需要保留的消息也执行独立的 `beginStep` → append → `commitStep` → 通知。append 或 commit 抛错时不发送通知，未提交尾部按原回滚机制撤销。`done` 不是持久化确认。
  - 截断响应只要带有工具调用，即使现有调用的参数已能解析，也按整次未确认工具波处理：不保存、不执行，使用相同输入在既有 `MAX_PROTOCOL_RETRIES` 限额内重试。只有不带工具调用的截断正文可保存后继续生成。保留消息若无法闭合检查点，不发送保存通知，而走原有错误回滚流程。
  - `runTurnWithRetries(host, adapter, input, onStream, opts?)` 的可选 `opts.maxRetries` 只能**下调**（取 `min(RAW_AGENT_MODEL_MAX_RETRIES, opts.maxRetries)`，可为 0）；产品层的模型备选链用它限制备选前的叠加重试，不传则行为不变。
- **tool_end 载荷**：`processToolResults` 写出的 `tool_end` 除 `name` / `ok` 外，带 `toolCallId`、`ran`（是否进入 `tool.execute`）、可选 `durationMs`、失败时的 `code`，以及经 `redactSecrets` 再按工具结果上限头尾截断的 `input` 与 `content`。审批挂起（`hold: 'approval'`）在返回时就写 `tool_end`，并带 `hold: 'approval'`，避免只有 `tool_start`。结果 `metadata` 或 JSON 正文里的 `childSessionId` / `teammateSessionId` / `reference: session:<id>` 会写成 `childSessionId`。`tool_start` 同样带 `toolCallId`。默认内核的 `turn_start` 带 `model`（有模型名时）和本轮提供的工具名 `tools`。
- **审批按调用逐项**：同一波里每个需要审批的工具各建一条审批，全部批准后才执行。被拒绝的调用写入失败的 `tool_result`，恢复时和后续普通轮次都不再执行。审批门通过 `closedByGate` 标出本波已关闭的调用，普通轮次据此跳过，不再为这一步重读整段会话；宿主没填这个标记时，只按未匹配 ID 过滤当前这一波，已经有结果的历史调用不会再执行。同一 ID 多次未闭合时按最后一次出现排序：历史 `a`、然后 `b`、再复用 `a`，结果是 `b` 和最新的 `a`。恢复波次时内核把已经定过的审批 id 放进 `settledApprovalIds`，宿主若再次询问（例如 Jev toolGate 返回 ask）必须沿用这些结果，不能另建审批。同一波只查一次审批表。实际需要审批的调用都会带幂等 key，包括 `permissionMode=ask` 下 `approvalMode` 为 `never` 的非只读工具。权限模式拒绝其中一个时，同波其余调用也各写一条未执行结果。
- **Shell 策略只看本机**：`max` 的目录浏览限额和无界扫描不把 `ssh` 远端命令里的 `find` / `ls` / `du` / `tree` 算成本机浏览。本机上的同类命令仍受原限额约束。
- **未分配目标的进度保存不重试**：`goal_checkpoint` 的结果带 `metadata.retry === false` 时，该结果落盘后本次执行结束（reason `goal_checkpoint_unassigned`，会话 idle），不再调用模型。成功的 `stopAt` 不变。没有这个标记的失败，包括来源范围拒绝，不走这条结束。产品只在现有的「No goal is assigned to this execution」上设置该标记，不新造目标。
- **告警先入历史**：`advisoryQueue.drainCombined()` 在 `packTurn` / `prepareTurnInput` 之前执行，`[risk-advisory]` 与 hook `systemMessage` 进入本轮可见历史，下一轮请求立刻能看到。
- **重复检测按结果进展**：`SessionLoopGuard.afterToolRound(calls, results)` 的 results 新增可选 `content`；两套内核均传入完整结果，RiskEngine 与 LoopGuard 共用同一个停滞计数。同一调用的完整成功结果出现新证据时重置计数；缺失、空白或失败结果不能证明进展。JSON 键顺序被规范化，timestamp / observedAt / fetchedAt / checkedAt / requestId / traceId / durationMs / elapsedMs 不作进展依据（仅 JSON 指定键，普通文本和业务时间字段保留）；业务状态、计数、正文保留。最多 128 组调用各保留最近 256 个结果指纹，避免 A/B 状态或交替调用被当成进展；任意新证据只重置共享状态域的停滞计数；这是有界观察启发式，不代表目标已经完成。工具调用轮不再被 assistant 内容复读提前截断，等待结果后判定；纯文字复读和失败保护保留。合法轮询有实际结果变化即可继续；长期 pending 仍受现有停滞阈值约束，本次不新增无限轮询豁免或自动重试有副作用操作。未传 content 的 SDK 宿主保持原来的保守行为，不新增环境变量。
- **状态域纪元、归档句柄与 LoopGuard 快照**：工具按 `fs` / `browser` / `memory` / `artifacts` / `web` / `mcp` / `team` / `default` 分域。同域成功写入把该域 epoch 加一，wave key 带上 `domain:epoch`，同域写入后的重读算新一轮。跨域无关读不推进其他域 epoch，也不清掉其他域的循环计数。失败熔断只看本轮再次失败的调用键；该调用成功后删除对应失败计数；同域写入成功后清空该域全部失败计数，允许重新验证原先 ENOENT 的读取。归档结果只规范化 Preview / 预览 行之前的 wrapper：`Handle:` 行、`[Tool output archived …]` 头、以及 wrapper 里已出现的 helper `handle=` 中的随机 `art-…` 句柄替换为 `[archive handle]`；Preview 正文和业务里的 `art-…` 标识仍参与证据指纹。`SessionLoopGuard.exportSnapshot()` / `restoreSnapshot(snapshot)` 完整保留 `sameCallStreak`、epochs、rounds、toolFailStreak、contentHashes、lookups 与 lookupTail。`SessionLoopGuardSnapshot` 从 `@ppeng/agent-loop/recovery` 导出。注入 `TurnKernelHost.durable` 后，内核把快照写入 `KernelCheckpointState.loopGuardSnapshot` 并在续跑时 `restoreSnapshot`；没有快照时才退回只恢复 `sameToolStreak`。自建检查点的宿主必须在落盘前 `exportSnapshot`、恢复后 `restoreSnapshot`；从 journal 读入时用 `normalizeLoopGuardSnapshot`。
- **重复检测按模型强弱**：`loop_settings.repeatGuard` 为 `weak`（默认，只约束弱模型）| `all` | `off`。`LoopConfig.repeatGuard` 合法值优先于已保存 KV；非法 override 回退 KV 或默认 `weak`。`resolveLoopConfig` 不给 `repeatGuard` 填默认，未设置时保持 `undefined`，生效档位由 `resolveRepeatGuardMode` 解析。弱模型 = heuristic（含 `__heuristic__`）或模型名分段含 mini / small / haiku / flash / nano / lite。未知名字算强。分档模型名优先 `adapter.modelName`，缺省回退 `loopConfig.modelName`，再由 `modelIdentity` 用会话 `modelOverride` / `modelRef` 补全；仍空时 `classifyModelTier` 用 adapter 名。未启用时，相同工具内容连续重复、以及没有工具调用的正文复读，都不会结束循环；shell 的目录浏览和代码搜索次数上限也不拦截。`applyRepeatGuard` 只放行 `repeat detection:` 与 `repeated model output` 两类中止；`unchanged lookup:` 与失败熔断不受档位关闭。失败熔断按同一次调用（工具名 + 参数）累计，换参数不共用；GUI 启动、无界扫描、沙箱、审批和敏感路径拒绝保持不变。没有合法 `LoopConfig.repeatGuard` 时内核每轮读 KV，不新增 `RAW_AGENT_*` 开关。`classifyModelTier` / `repeatLimitsActive` / `applyRepeatGuard` / `parseRepeatGuardMode` / `resolveRepeatGuardMode` / `modelIdentity` / `DEFAULT_REPEAT_GUARD_MODE` 从主入口和 `./recovery` 导出。`max` 装配层的 shell 浏览/搜索上限只读已保存 KV。
- **引擎总闸**：`loop_settings.engineEnabled === false` 时，`resolveSteerDrainPolicy` 忽略已保存的 `steerDrainPolicy`，用默认 `next_shot_only`。字段缺省仍读已保存档位。不新增 `RAW_AGENT_*`。
- **补偿回滚写进结果**：`ToolLoopHost.compensate` 返回已回滚的 `toolCallId` 后，这些调用的结果改为 `ok: false`，并说明变更已撤销。只回滚磁盘、仍留下成功结果，会让下一轮按「文件已写入」继续改。
- **JSON 来源不可用停轮**：`memory_read`、`history_search`、`history_read` 第一次返回 `error_code` 为 `SOURCE_UNAVAILABLE` 的 JSON 时原样交回，不中止。同一 AbortSignal（没有信号则按 session 与 writer）上同一工具、同一 ref 的下一次不再执行，结果改为 `Source unavailable. Stopped this turn. Do not call this tool again.`，并写 `recovery_abort`（`reason` 与 `trigger` 为 `source_unavailable`）。宿主可选实现 `ToolLoopHost.abortTurn(sessionId, signal)` 中止该轮控制器；省略则只记 trace。换 ref 或下一回合仍执行。`ACCESS_DENIED` 不记录、不改写、不中止。
- **工具执行内部职责**：`runtime/tool-loop.ts` 的 `refuseBeforeDispatch` 处理未知工具、脏参数、会话禁用的外部工具和 schema pin，并在 `tool_start` 之前返回；这些拒绝仍作为结果交给 `processToolResults`，写下带 `toolCallId`、`ran: false` 和 `code` 的 `tool_end`。`filterValidToolCalls` 拦下的外部工具，以及审批软拒绝，在当时就写同样的 `tool_end`。`checkToolCapabilityPin` 仍负责 pin 校验与失败 trace（`capability_pin_fail` 带 `toolCallId`）。`prepareToolResultContent` 按脱敏 → 归档 → 必要时截断处理结果。`captureToolSnapshot` 尽力捕获补偿快照，失败时返回 `undefined`。异常收尾在 `toolExceptionResult`。这些均为私有 helper；保持 pin 校验在 `tool_start` / 生命周期钩子之前，结果处理在执行后的 try/catch 内，不改变审批或异常契约。
- **工具结果脱敏**：宿主提供 `redactSecrets` 时，每个工具结果（含抛错信息）在归档或截断前都会经过它，不限 shell。
- **来源不可用的轮次边界回归**：JSON `SOURCE_UNAVAILABLE` 的去重归属原始 turn signal；SDK 内部关联到同一父信号的工具作用域共享判定，下一 turn signal 重新开始。没有信号的宿主按 `session.id` 与 `activeWriterRunId` 隔离，下一执行应使用新的 writer。`src/runtime/tool-loop.test.ts` 直接通过 SDK 工具执行入口验证这两条路径与真实执行次数；不能只依赖 core shim 测试来推断 SDK 源码覆盖率。
- **执行代际与暂停恢复**：每次内核执行（包括审批恢复）使用新的 writerRunId；审批 checkpoint 的 writerRunId 仅为原暂停信息，不是再次执行的授权。claimWriter 必须拒绝有效占用；显式 expectedWriterRunId 即使遇到空占用也必须拒绝旧写入，只有不带显式代际的空占用写入保留 legacy 行为；恢复取得资格后重读 checkpoint，已被其他执行者消费的暂停不重放。内核等待异步完成/失败/暂停处理全部落盘后，才在 finally 释放占用，审批暂停也释放执行占用并保留 interrupt。宿主可实现 TurnKernelStore.runWithWriter(sessionId, runId, fn) 将整个异步执行绑定到该代际，并实现 isWriterCurrent 让失效回调仅记录 stale_writer_rejected，不改写新状态；省略端口的单写者宿主保持兼容。Node SQLite 宿主用异步上下文、原子占用比较更新及 OS 持有的锁证明活跃性；mini 内核不引入任何 Node 模块。ToolLoopHost.assertSessionWritable 是可选的派发前检查，工具波每个 chunk 及真正执行前检查取消/写入资格，已发出的外部副作用不承诺撤销。
- **内核入口分层**：公开 `runSessionKernel(host, sessionId, options)` 仍使用原签名；内部 admission wrapper 负责 claim、可选 `runWithWriter` 和最终释放，原 turn 实现保持独立。取得执行资格后必须在 writer scope 内重读 session、agent 和 pending approvals 并重新判断暂停/恢复；不能只检查 interrupt 是否存在。已消费的暂停不重开模型，新暂停保留最新审批和工具ID；等待事件失败也释放 claim。模型调用、异步 completion 及释放都在同一 writer scope 内，宿主无需传入内部执行状态。
- **工具结果去重**：`processToolResults` 每次调用复制宿主 `pairedToolCallIds` 返回的历史集合，并在结果成功追加后更新本批集合；同批重复结果只记录第一份，且不重复发送其截图、A2UI 或结束 trace。未提供历史回调时仍保证同批去重；跨批去重依赖宿主返回当前有效对话的已配对集合（可用 `pairedToolCallIdsFromMessages`）。集合不会跨调用缓存或反向修改宿主集合，因此历史已完成后再次使用同一调用 ID 的新调用仍可记录结果。相关改动执行仓库 `pnpm run test:pairing` 并复核 `skills/verify-tool-call-pairing/SKILL.md` 中的代码/模型对应关系。
- **上下文溢出有界恢复**：`isContextOverflowError` 统一识别结构化 HTTP `status`/`statusCode === 413`、沿 `error`/`cause` 链路（含循环保护、深层嵌套及字符串 `error` 字段）收集的 SSE 错误码与类型（包括外层通用码下嵌套的溢出码、`midStreamError` 与 Responses 扁平 error 事件保留原始 `cause`、以及纯对象 `{ message }` 首次分类）、沿消息链首个显式响应状态前缀（`HTTP 413` / `HTTP error 413` / `status 413` / `failed with <code >`，不被正文诊断码否决，也不误判非 413 响应前缀、URL 查询参数或请求 ID 中的 `413` 子串）及 `context_length` / `Context length exceeded` / `context window` / `payload too large` / `maximum context` / `prompt is too long` / `exceeds token limit`；`runTurnWithRetries` 与 `retryDelayMs` 对溢出错误立即失败交回内核，不原样退避重试。内核同一次模型失败最多强制压缩两次，压缩、重新打包、handoff 与 `fitModelRequest` 期间的取消均走标准中止清理；若前次尝试已流式输出则先发 `stream_reset(reason: 'retry')`；只有本次结果带 `replaced`（或首次溢出且本轮确实携带记忆附录并通过 `overflowSkipAppendix` 剥离附录）**且在同阶段（首轮已在 `fitModelRequest` 抛错则按拟合前对比，否则按 handoff 与 `fitModelRequest` 之后最终模型输入对比）严格缩短**才重试模型，否则立即停止并抛出，不再空转。溢出重试开启 `overflowSkipAppendix` 时打包传入 `appendixCacheScope: 'skip'` 与 `skipCache: true`（`overflowSkipAppendix=false` 时走 `'normal'` 且不跳过缓存）。`persistentMemory: 'off'` 的 fast 模式使用 `appendixCacheScope: 'fast'`（仍写准备缓存，不被 `skipCache` 关闭），并在调用 `buildMemoryAppendix` 时传入 `skipMemory: true`：只跳过持久记忆召回，仍注入宿主返回的 Bot 默认加载与本轮显式技能附录，且不读 working-log 尾。可选 `TurnKernelPrompt.appendixCacheTag?(session)` 返回缓存指纹；内核在会话存在时读取它，并以 NUL 拼进 `appendixCacheScope`（如 `fast\0<tag>`）。同一 fold 与 `session.updatedAt` 下，预加载版本或目录代次变化会使附录缓存失效。`PrepareTurnInputDeps.appendixCacheScope` 计入附录缓存键；`skipCache: true` 不读也不写准备缓存，空附录不能命中后续正常轮。

---

## 2. 嵌入使用范式（Consumer Usage）

### 2.1 组装式调用（`createAssembledLoop` + `createHandle`）

会话入口是 `createAssembledLoop({ preset })`，再 `createHandle(sessionId)`。`createHandle` 只在 `full` / `max` 上提供。不要把 `createAgentLoop` 当作会话入口（它是这两个档位内部用来造句柄的工厂）。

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

同一句柄也可以 `for await (const event of handle)`。`event.type === 'model_done'` 之后可以 `handle.steer(...)`。

### 2.2 浏览器 / 扩展轻量级嵌入（`createMiniAssembledLoop`）

```ts
import { createMiniAssembledLoop } from '@mage-ai-lab/agent-loop/mini';

// customWebWorkerModelAdapter / inBrowserTool 由宿主提供，不是本包导出。
const miniLoop = createMiniAssembledLoop({
  io: {
    model: customWebWorkerModelAdapter,
    tools: [inBrowserTool],
  },
});

const sessionRecord = await miniLoop.run('session-web-1');
```

### 2.3 可选宿主钩子

- `checkToolApprovals` / `resolveTurnTools` 可以返回同步结果，也可以返回 `Promise`。内核会 `await`。
- `buildMemoryAppendix(ctx, opts?)` 也可以返回 `string | Promise<string>`（附录编译含异步 I/O 时）。`opts.skipMemory === true`（fast 模式，`persistentMemory: 'off'`）时跳过持久记忆召回，仍可返回 Bot 默认加载或本轮显式技能等动态附录。省略 `opts` 时行为与原来一致。
- `appendixCacheTag?(session)` 可选。返回值变化会使 `prepareTurnInput` 的附录缓存失效，即使消息 fold 与 `session.updatedAt` 没变。没有实现时缓存范围仍是 `normal` / `fast` / `skip`。
- `PrepareTurnInputDeps.viewCacheTag?(session, budgeted)`（亦可通过 `AssembledLoopIo.viewCacheTag` / `TurnKernelHost.viewCacheTag` 注入内核）返回模型输入视图所依赖的宿主状态指纹。将图片冷热档位、总览拼图 ID、引用图与共享撤权状态纳入指纹，变化时重建视图和记忆附录。`replyTo` 本身已计入消息指纹。
- `estimateMessageTokens(messages, options?)` 通过 `@ppeng/agent-loop/model` 提供。可传 `EstimateMessageTokensOptions.isColdImage(assetId)`，让已归档且没有内联 `source` 的图片按 `[archived image <assetId>]` 计费。有内联来源的图片仍按原图计费。
- `beforeModelTurn?`（mini 可不实现）：主模型调用前；返回 `skip_goal_done` 时跳过深模型并以目标已完成收尾（不伪造 assistant 正文）。
- `evaluateGoalGate?`：软停时调用。入参带 `finalTurn`：为 `true` 表示这是轮数上限强制作答的最后一轮，工具已关闭，返回 `continue` 也不会再跑一轮。宿主的完成检查在这一轮应只记录结论，不要打回。
- **轮数上限的结局**：`forceAnswerOnLastTurn` 的最后一轮正常作答后，`session.metadata.outcome` 记为 `{ kind: 'idle', reason: 'max_turns', answered: true }`，`onSessionOutcome` 报 `partial`（`signals.reason='max_turns_exhausted'`、`answered: true`），不再记成 `end`。循环跑满而没有作答时仍是 `reason: 'max_turns'`，没有 `answered`。只关心「有没有可投递的答复」的调用方用 `endedWithAnswer(outcome)`（`@ppeng/agent-loop/session` 导出，同时导出 `TURN_LIMIT_REASON`），不要直接比较 `reason === 'end'`。
- **恢复提示措辞**：`formatRecoveryAdvisory` 与 `formatRiskAdvisory` 要求先换策略（换工具、换输入、拆小步），只有确实只有用户能解决时才问用户。
- `chooseRecovery?`（mini 可不实现）：在内核已有的离散恢复动作中择一；返回 `null`/非法 id 则保持硬编码路径。
- **PTC `resolveJevHooks?`（`createPtcExecTool` 依赖，仅 max/`node:vm` 路径）**：宿主可在每次 `ptc_exec` 时返回 `{ noul(instructions), choice(instructions, options) }`，注入到沙箱全局 `jev`；返回 `undefined` 则**完全不注入** `jev`。SDK **禁止**静态 import Jev HTTP 客户端（尤其 mini 链路）。产品侧仅在 Jev `profile=custom` 且勾选 `ptcDecide`、已保存 baseUrl 时由 `packages/core` 提供实现（复用 `askJev`）。
- **PTC 只读工具与审批**：`ptc.kind==='read'` 的工具在 cell 内直接 `execute`，不走审批。若该调用的 `tool.needsApproval(context,args)` 为 true（例如 `read_file` 带 `machineId` 读远端机器），`buildPtcNamespace` 的绑定返回 `{ ok:false, error:'approval_required' }` 而不执行，模型需在 cell 外直接调用该工具。

Jev 不是 SDK 模块：未配置入口时宿主不调用它，SDK 接入参数里也不出现 Jev 客户端。

### Responses 的阶段状态

宿主拼装系统提示时，可在 `buildSystemPromptParts` 的返回值或直接传入的 `ModelTurnInput` 上设置 `sessionPhase: { offset, text }`。`offset` 是完整系统提示中的 JavaScript 字符串偏移，指向阶段段落开头的两个换行，`text` 是紧随其后的宿主阶段描述。两个内核都会传递这个字段。只标记宿主生成的段落，偏移在拼装时计算。

普通和流式 Responses 请求把匹配的阶段作为最后一条 `developer` 消息发送，其他指令留在 `instructions`。每次重新构造当前模型输入，历史压缩或请求重试后也只携带一份当前状态。宿主未标记阶段或后续处理改动了对应段落时，沿用完整系统提示。Chat Completions 和 Anthropic 继续读取完整系统提示。

### Responses 流终止与回归契约

- OpenAI chat-completions 的流式与非流式请求把历史 `system` 提示按原顺序合并到唯一的首条 system 消息，放在主 system prompt 之后；对话主体只保留非 system 消息的原顺序。兼容仅接受开头 system 的网关；不改写持久化历史，也不降低系统提示权限。回归：`src/model/system-prefix.test.ts`。

- `OpenAiResponsesAdapter.runTurnStream` 接受 `response.completed` / `response.done` / `response.incomplete`；不完整响应保留已有文本、`usage`、`finishReason` 与 `truncated`。兼容网关终止帧省略 `output` 时，继续使用累计分片，不能丢掉终止帧的用量与截断信息。
- `response.failed` / `response.cancelled`（以及终止帧中的对应 status）必须抛错，不能伪装成成功的空回答。重试仍由上层 tool-loop 负责，不在 adapter 内新增重试。
- 与共享适配器重构合并后，上述处理集中在 SDK 的 Responses 事件 handler / `finishResponsesStream`；core 保持薄 shim。终止帧有实际内容（含兼容字段 `output_text`）时优先采用，否则保留累计分片并合并终止元数据。
- `rewindUncommittedTail` 以带 `seq` 的折叠可见消息判断是否仍有尾部；不能把 `hideRange` 自己追加的 WAL 控制行当成新尾部，重复恢复必须幂等。不提供消息 `seq` 的自定义宿主保留物理 WAL head 的保守回退。
- SDK 单测包含 `src/model/responses-terminal.test.ts`。跨 SDK/core 的分片、工具参数、重复终止帧、HTTP 错误和取消契约由根目录 `scripts/test/responses-protocol.test.mjs` 检查（先构建，随后 `pnpm run test:unit`）。
- 公开 npm 包另跑 `pnpm run test:package`：改 scope 后打 tarball、隔离安装、校验所有 exports/类型解析、mini 静态依赖闭包和实际 mini 会话。发布脚本只发布同一批验证过的 tarball；不以 workspace 内导入成功代替产物验收。

观测也在宿主侧。内核只调用 `emitTrace`。`packages/core` 把这些事件镜像到 Langfuse（Lab「更多 → Langfuse」；没保存入口不会上报），并把真正发出的 Jev HTTP 记成 `jev_call`，在 Langfuse 里是当前轮下面的 `jev.<切入点>`。没发出 HTTP 的切入点不会出现。不要为了 Langfuse 或 Jev 在 mini 里静态 import Node。

### 2.4 Auto-review 卡上的种类与拦截原因

高危 Shell/MCP 的 `evaluateAutoReview` 在 `soft_block` 与 `require_card` 上带 `kind`（`shell` | `mcp`）和人类可读 `blockReason`。待审批卡的 `reason` 写成 `Auto-review (<kind>) blocked high-risk <tool>: <blockReason>`，指纹参数仍不含升级标志。Lab 卡片用这个种类显示 Shell / MCP 徽章，并用冒号后的 `blockReason` 说明为什么拦住。控制流不变：默认 soft-block、带 `requestSmartModeApproval` 出卡、批准后同指纹放行、拒绝终局；用户保存的 `permissionMode=bypass` 全自动跳过新审批（含 Auto-review 与 pre-tool ask），已有同指纹明确拒绝仍失败，不再弹卡。默认非 bypass 行为不变。

宿主可选实现 `ToolLoopHost.savedShellIsolation()`（也可直接给 `evaluateAutoReview({ ..., savedIsolation })`）返回负责人已保存的隔离方式。返回 `direct` 时，显式 `isolation: "direct"` 本身不再算高危（和省略该字段的效果一样）；命令命中 `rm ` 等高危模式仍拦。未实现或返回其它值时行为不变。

### 2.5 审批记录上的可选过期字段

`ApprovalRecord`（`src/types.ts`）可带 `expiresAt` / `expireReason` / `wakeSource`。这三个字段只描述产品层的无人值守审批：cron、Bot routine、调度等唤醒会写入截止时间；人坐在 Lab 对话里提起的审批不写。到点后由产品层把审批拒绝并记上 `expireReason`，且不执行该工具。循环内核创建审批时只透传字段，不解释超时、也不因为超时改控制流。

`ApprovalRecord.authorizedBy` 是可选字符串数组，最多 4 个。高危 Shell/MCP 出卡，或给一张还没有引用的待审批回执补记时，把工具输入里的 `authorizedBy` / `authorized_by` 规范化后写入回执：去掉空白、重复和非 id，保留首次出现顺序。没给就省略，不写成空数组。指纹参数仍不含这条引用，也不含升级标志。引用不是放行开关：没有 `requestSmartModeApproval` 时照旧 soft-block；`permissionMode=bypass` 也不能凭引用绕过。子代理只能提交父级已经交给它的、以 `p` 开头的 id；运行时不翻聊天记录，也不编造 id。批准之后这条引用留在回执上。`normalizeAuthorizedBy` / `readAuthorizedBy` 是这对行为的公开纯函数。

### 2.6 L4 句柄控制契约（`AgentLoopHandle`）
- `handle.step()`：执行单个细粒度步骤（单步调试或受控推演）。
- `handle.run()`：连续循环运行直到会话挂起（waiting_approval / ended / error）。
- `for await (const event of handle)`：流式消费生命周期事件（`turn_prepared` -> `model_done` -> `tools_done` -> `ended`）。
- `handle.steer(message, options)`：向正在运行或即将运行的轮次注入用户修正指令。返回 `started`（已入队下一轮）、`steered`（已并入当前可转向轮次）、`not_submitted`（空文本、无会话或会话已结束等原因被拒）。daemon 的 HTTP 投影才把 `not_submitted` 写成 `rejected`。规范 Bot 对话（`mode: chat` 且 `canonicalBotChat`）在回合运行中一律按 `steered` 落入下一枪（`next-step`），即使循环策略是排队或关闭、调用方写了 `next-run` 也不再等到整轮结束；这不是工具审批。普通会话仍遵守 queue / steer / disabled。`steerMode: subagent` 不改落点。
- `handle.abort()`：软中断当前轮次。
- `handle.fold()`：获取经过投影和折叠处理后的结构化消息历史。
- 可见历史：折叠结果在 token 预算内时，不会按 `MAX_VISIBLE_MESSAGES`（24）从尾部硬切，条数上限也不会丢掉最新用户消息。需要裁切时保留最初的系统提示和最新用户消息，并且只在闭合的工具回合（助手 `tool_calls` 加上对应工具结果）边界下刀。超过 token 预算时仍走 `autoCompact` 摘要；摘要失败则退回上述钉住规则，不再盲目切片。

### 2.7 会话状态 `unknown`

`SessionStatus` 包含 `unknown`。委派子会话（`mode: 'subagent'`）在进程退出时若仍是 `running`，宿主启动时把它写成 `unknown`：外部副作用是否已经发生无法判断，所以这是终态，不能再跑一遍并记成成功。`decideSteerAdmission` 把 `unknown` 与 `completed` / `failed` 一样视为已结束。SDK 不另建子任务监督器；心跳或超时只接已有钩子，当前没有这类钩子。

### 2.8 模型适配器、重试与流重置（`@ppeng/agent-loop/model`、`streaming`）

- **唯一实现**：OpenAI Chat / Responses（`OpenAICompatibleAdapter`，`httpKind`）与 Anthropic（`AnthropicMessagesAdapter`）只在本包实现。`packages/core/src/model/model-adapters.ts` 只是薄 shim（继承并默认 `env: process.env`），**不要**在 core 里再复制一份解析逻辑。
- **失败要响亮**：非 2xx 抛 `UpstreamHttpError`（`status`、`retryAfterMs`、`requestId`）；流内 `error` 事件、`response.failed`、无终止事件的 EOF、连接重置抛 `UpstreamStreamError`。不要把半截流当成正常结束返回。
- **重试**：`runTurnWithRetries` 用 `retryDelayMs(error, attempt)`：优先尊重 `Retry-After`（`parseRetryAfterMs` / `retryAfterMsOf`），上限 `MAX_RETRY_AFTER_MS`（120s，等于上限仍等待），否则按 2、4、8、16、30 秒指数退避（30 秒封顶）；等待可被 `signal` 中断。
- **重试预算与分类**：默认首次请求加 5 次重试；已有 `RAW_AGENT_MODEL_MAX_RETRIES` 覆盖次数，`opts.maxRetries` 仍只能下调。共享纯分类器 `classifyModelError` 位于 SDK model 子路径，core 只 re-export；明确鉴权、无效参数、内容过滤、取消和 watchdog 错误不原地重试，既有上下文和协议恢复仍由 kernel 处理。产品普通 Agent / Bot（含 mini 组装）注入产品重试 host；SDK mini 默认自身仍是单次请求。产品备选链主模型用完整配置预算，备选最多重试 1 次。
- **分类优先级**：`classifyModelError` 先由独立的结构化信号判定处理 watchdog、超时、取消及内容过滤，再判断上游状态码，最后匹配文本；错误分类拆分不改变返回形状、优先级或重试资格。
- **重试进度**：`ModelStreamChunk` 新增 `model_retry`，包含 `phase`（waiting / requesting / switching / recovered / failed / cancelled）、`model`、`retry`、`maxRetries`、`requests`、`message`、`reason`（temporary / exhausted / wait_limit / permanent）及等待时的 `delayMs`。`ModelAdapter.modelName?` 提供真实模型标识，缺失回退 `name`。进度可经 `onStream` 输出，即使 adapter 没有流式方法。SDK 的 requests 是本次调用实际请求数；产品备选包装累计同轮各候选次数。failed 是当前候选失败，宿主可继续切换；只有整轮错误才是最终失败。消费者对 waiting 按接收时间倒计时，requesting / switching 切换提示，recovered / cancelled 清除提示。进度事件不使 stream-reset tracker 变脏。
- **发模型前的最后一刀**：可选 `TurnKernelHost.fitModelRequest` / `AssembledLoopIo.fitModelRequest`。内核在微压缩之后、`runTurnWithRetries` 之前调用它，入参已是即将送出的 `systemPrompt` + `tools` + `messages`。不提供则原样送出。产品用它把普通会话压到上下文窗口的 20%；规范 Bot 会话不走这刀。不要在这里丢掉最新一条用户消息。
- **`stream_reset` 契约**：同一轮重新开始出流（重试、或宿主切到 fallback 模型）前，内核先发 `{ type: 'stream_reset', reason: 'retry' | 'fallback' }`。消费者必须丢弃**上一个 `done` 之后**累积的增量文本 / 推理 / 工具参数，再接收新流，否则会出现半截答案 + 完整答案的重复。宿主自己做 fallback 时用 `createStreamResetTracker(onStream)`：把增量交给 `tracker.onChunk(chunk)`，换下一个模型前调 `tracker.resetIfDirty('fallback')`（上一次尝试没出过字就不发）。core 的 `l5-bindings.ts` 中 `fallbackStream().forAttempt(i)` 就是这样接的。
- **取消**：`ModelTurnInput.signal` 一路传到 `fetch`；宿主（如 daemon SSE）在客户端断开时 abort，即可同时放弃上游请求。
- **思考力度**：`ModelTurnInput.reasoningEffort` 可选，只接受 `low` | `medium` | `high`。缺省时 chat、responses、Anthropic 的请求体都不带力度字段。有值时：Chat Completions 写 `reasoning_effort`，Responses 写 `reasoning.effort`，Anthropic Messages 写 `output_config.effort`。流式与非流式同一套。`completeText` / `summarizeMessages` 不读这个字段。产品在 Lab「设置 → 行为 → 思考力度」保存 `off | low | medium | high`（默认 `off`），下一轮对话才带上；不新增环境变量。回归：`src/model/reasoning-effort.test.ts`。

### 2.9 上游回放测试工具（`src/testing/upstream-replay.ts`）

- 用随机端口的 `node:http` 服务器按 JSON fixture 回放真实上游的 SSE / JSON 响应，驱动**真实**适配器（不 mock fetch）。fixture 字段：`provider`（`openai-chat|openai-responses|anthropic`）、`mode`（`stream|json`）、`responses[]`（`status`、`headers`、`events[]`（`event`/`data`/`raw`）、`split`（`event|whole|{bytes}`，用于切断 JSON / UTF-8）、`delayMs`、`end`（`end|destroy|hang`））、`abortAfterMs`（轮次超时，模拟上游卡死）、`expect`（文本、推理、工具调用、`stopReason`、`usage`、`requestId`、错误正则与字段、命中次数、请求体等）。
- fixture 在 `src/testing/upstream-fixtures/*.json`；vitest 回放全部 fixture，`packages/core/test/upstream-replay.test.js` 再经 core shim 回放一遍并核对错误分类。新增上游异常时**先加 fixture 复现**，再改适配器。
- 测试里的假 key 用 `replayApiKey()`（运行时拼接），不要在 fixture 里写像真实格式的密钥。
- 同一文件里的可编程脚本仍不从 `index.ts` / `mini.ts` 导出（mini 保持零 Node 静态依赖）。`chunkGate()` 返回 `{ wait, open, isOpen }`；`ReplayResponse.gates` 或 `eventGates` 按 `replayWrites` 的序号在写出该帧/字节片之前 `await wait`，响应关闭或客户端中止会解除等待。`httpStatus(status, { retryAfter, body, times })` 展开成多条响应。`sseResponse`、`streamError`、`cutAfter`（`end: 'destroy'`）、`noTerminal`（干净结束但没有完成标记）、`loopingReply(text, { repeat, format })`（`chat` / `responses` / `anthropic`，连接保持打开）用来组合故障。`extractSystemPrompt`、`extractOfferedToolNames`、`extractLastUserText` 读取 chat / responses / anthropic 请求体。会话装配在 core 测试 helper `bootUpstreamSession`（`packages/core/test/helpers/boot-upstream-session.js`），等待走条件而不是固定 sleep。构建与单测命令不变：`pnpm run build` 然后 `pnpm run test`。

---

## 3. SDK 开发者开发与扩展规范

当修改 `packages/agent-loop` 时，遵循以下 7 步标准开发流程：

1. **实现功能**：在子目录（`turn/`、`session/`、`model/`、`streaming/`、`recovery/` 等）中实现纯逻辑。
2. **注册模块元数据**：若新增了模块，必须在 `packages/agent-loop/src/assembly/presets.ts` 的 `LOOP_MODULES` 中登记最低档位与 Node 依赖标志：
   ```ts
   { id: 'my-feature', minPreset: 'normal', nodeOnly: false, load: 'static' }
   ```
3. **装配挂载**：在对应档位的 host 文件（`mini-host.ts`、`normal-host.ts`、`full-host.ts`、`max-host.ts`）中接入该模块。
4. **导出接口**：在 `src/index.ts` 以及 `package.json` 的 `exports` 中暴露对应的子路径。
5. **单测覆盖**：在同级目录建立 `*.test.ts`，覆盖典型分支与边界条件。
6. **验证构建与测试**：
   ```bash
   cd packages/agent-loop
   pnpm run build   # tsc -b 检查
   pnpm run test    # vitest 测试
   ```
7. **同步更新 Skill**：**核心指令——任何对 API 导出、档位或核心契约的改动，必须同步更新本文件（`skills/agent-loop/SKILL.md`）与 `references/`**。

### Multimodal tool observations

`ToolExecutionResult.images?: ImagePart[]` carries host-ingested image asset references (not raw base64). `executeSingleTool` preserves them. `processToolResults` writes tool results that are not already paired, then appends one explicitly labeled tool-observation image message, so parallel tool waves stay valid for model providers. A `pre_tool_use` hook that returns `permissionDecision: 'ask'` sets `hold: 'approval'` on `ToolLoopResult` / `ToolExecResult` and does not execute the tool. The kernel persists the other results in that wave, then parks the session in `waiting_approval`. Hook-ask approvals are keyed by tool call id plus a hash of the tool name and input, and the latest record for that exact key wins. Both permission-mode and hook-ask lookups select by `createdAt` (normalized ISO 8601 UTC timestamps; equal timestamps use the last listed record), so a later approval supersedes an older rejection. Hook asks lazily share one approval index across the entire execution wave, including sequential chunks; each new wave or direct `executeSingleTool` call gets a fresh lookup. If that key already has a rejected approval, `executeSingleTool` returns one terminal tool result whose content is `用户拒绝` (no `hold`) and does not create another approval. A later call asks again when the tool call id, tool name, or input differs, including when a provider reuses the same id; approving that new request lets the tool run. `ToolLoopHost.pairedToolCallIds` lets the host skip a tool call whose latest occurrence already has a following `tool_result` (for example after cancel closed the wave). A reused id such as `heuristic_read_dir` stays open until a result follows that latest call. The host supplies image ingestion and `resolveImageDataUrl`; the portable loop imports no desktop runtime. macOS app control is a host tool, not in the portable loop. Test: `src/runtime/tool-loop.test.ts` multimodal observations. `BROWSER_TOOLS` includes `browser_screenshot` with navigate / snapshot / click / type. Plan mode treats it as read-only, like `browser_snapshot`. The host ingests the PNG into the image-asset store; the loop only sees `assetId`.

`processToolResults` passes `TOOL_MEDIA_OBSERVATION_KEY` (`tool-media-observation`) to `ToolLoopHost.appendMessage` for the media observation. The exported `isToolMediaObservationMessage(message)` accepts the exact key, a colon-suffixed key, and the legacy observation text prefix on user-role messages. Contact sheets and memory appendices prefer the latest human message, with a fallback to the latest user-role message.

`prepareRichView` supplies the containing message as the optional second argument to `getImageAsset`. Contact-sheet lookup supplies only the asset ID. A host can project a cold image into the model request when the latest user message explicitly quotes it, while other occurrences of that image still use their archived placeholders. Asset visibility and stored retention remain the host's responsibility.

### Context reliability: protected compaction and rolling summary

`selectCompactableClosedRange(messages, keepRecent?)` selects a closed range while preserving leading system messages and the latest user message. `runAutoCompact` uses this selector without falling back to a prefix that consumes protected content. If no range is available it may shorten a closed tool result, or report `no_closed_range`. Empty summary output returns `empty_summary` without replacing history. Summary callback failures still throw for compatibility; product hosts must catch them and trace `summary_failed` while keeping original history.

A prior `session.summary` is supplied to the summary callback as a synthetic system message without a WAL sequence. Callbacks update that prior summary; `capSummary` limits the updated result, and the final text replaces `session.summary` once (it is no longer concatenated again). Archive callbacks still receive only the original selected messages. Product hosts may append bounded source navigation, and should inject the resulting summary into the model request only once.

`history_search`, `history_read`, and `memory_read` are classified as read-only evidence tools and included in planner/fast profiles. They bypass automatic result re-archiving so paginated evidence references remain usable. Authorization remains the product tool host's responsibility.

- `compact-summary` 是保留的滚动摘要 replacement key：`foldSurface` 只显示最新成功 replacement 的摘要，即使新压缩范围未包含旧摘要；原文与旧摘要仍保留在审计 WAL。隐藏最新摘要不会复活旧摘要。其他 key 的可见性语义不变。

Quoted inbox items are exempt from lossy overflow summarization: the configured overflow cap applies to summarizable inputs. Their exact pointers must remain pending until the model receives them; never acknowledge a quote through a system summary that omits its source.

Session forks copy WAL nodes with fresh IDs. Memory and SQLite hosts must remap each copied replyTo.messageId to the copied original in the child, keeping excerpt/botId and parent history unchanged. Targets absent from the copied prefix must never trigger cross-session history lookup.
Product hosts must also preserve history visibility restrictions when forking. A copied prefix does not grant group membership: retain revoked source ranges and conservatively close active/pending group exposure at the copied boundary, without blocking new private child input or changing parent restrictions. A host unable to persist these constraints must reject the fork.

### 原生图片、音频、视频文件输入

`@mage-ai-lab/agent-loop/model` 导出 `readMediaFile(path, { mimeType?, maxBytes?, assetId?, signal? })`、`ReadMediaFileOptions`、`MediaInputError` 和 `MediaProfile`。它读取原文件字节并编码 Base64，不做 OCR、转写或视频抽帧。Node 文件 I/O 仅在 model 子路径；mini 静态依赖仍不引入 Node。文件类型按扩展名推断或显式 MIME 指定，不做媒体解码/内容嗅探；格式是否可解码由上游模型验证。默认每文件上限 6 MiB 原始字节，拒绝空文件、目录、未知类型和超限；取消信号贯穿读取与上游请求。上游对整次请求、时长、编码的限制仍须遵守，大文件可由宿主上传后使用 HTTPS URL。

`MessagePart` 新增 `AudioPart`、`VideoPart`，与 `ImagePart` 合称 `MediaPart`（主入口/types 均导出）。均保留 `assetId` 和 `mimeType`；可选 `source: { type: 'base64', data } | { type: 'url', url }`。Base64 是原始编码串，不能带 data URL 前缀；URL 必须 HTTPS 且不含用户名密码。SDK 不下载远端 URL，不自动上传文件，也不把消息中的字符串路径当成本地文件读取授权。宿主应先完成文件授权再调用 `readMediaFile`。

| 适配协议 | 图片 | 音频 | 视频 |
|---|---|---|---|
| Chat Completions，`mediaProfile: 'openai'`（默认） | image_url | input_audio，WAV/MP3 原始 Base64 | 明确拒绝 |
| Chat Completions，`mediaProfile: 'qwen-omni'` | image_url | input_audio，data URL / HTTPS URL；WAV/MP3/AAC/AMR/3GPP | video_url，data URL / HTTPS URL |
| Responses / Anthropic | 原生图片 | 明确拒绝 | 明确拒绝 |

`mediaProfile` 是 SDK 构造参数，声明请求协议，不根据模型名猜测能力、不新增环境变量。调用方必须选择支持对应模态与协议的模型/网关；Qwen-Omni 方言不是任意 OpenAI 服务的视频标准。流式/非流式共用序列化；含音视频时请求 `modalities: ['text']`，本功能只解析媒体并返回文字，不生成音视频。部分上游只支持流式，应使用 `runTurnStream` 或在循环中提供流回调。

```ts native-media
import { createAssembledLoop } from '@mage-ai-lab/agent-loop';
import { OpenAICompatibleAdapter, readMediaFile } from '@mage-ai-lab/agent-loop/model';
import { createDefaultMemoryStore } from '@mage-ai-lab/agent-loop/mini';

// upstream 由宿主现有配置提供，不新增功能开关环境变量。
const model = new OpenAICompatibleAdapter({
  ...upstream, // { baseUrl, apiKey, model }
  useJsonMode: false,
  mediaProfile: 'qwen-omni',
});
const { store, surface } = createDefaultMemoryStore();
const loop = await createAssembledLoop({ preset: 'normal', io: { model, store } });
const session = surface.createSession({ title: '媒体分析', mode: 'chat', agentId: 'general' });
surface.appendMessage(session.id, 'user', [
  { type: 'text', text: '结合图片、录音和视频，描述发生了什么。' },
  await readMediaFile('/authorized/photo.png'),
  await readMediaFile('/authorized/audio.wav'),
  await readMediaFile('/authorized/clip.mp4'),
]);
await loop.run(session.id, { onModelStreamChunk: chunk => console.log(chunk) });
```

也可以把这些 parts 放入 `ModelTurnInput.messages`，直接调用适配器的 `runTurn` / `runTurnStream`。只做单张图片单次问答时原来的 `runOpenAiVisionTurn` 继续有效。

大型/持久化会话建议只保存资产引用：省略 `source`，注入 `AssembledLoopIo.resolveMediaDataUrl(part, sessionId, signal?)`；宿主按会话校验访问权，返回匹配 MIME 的 data URL 或 HTTPS URL。内核绑定 sessionId 后以 `ModelTurnInput.resolveMediaDataUrl(part, signal?)` 传给模型。优先级为 source → 通用解析器 → 旧的图片 `resolveImageDataUrl`。full/max 中内联图片不依赖图片资产库；旧的引用图片仍须提供 `getImageAsset` 来实施 hot/warm/cold 留存策略。音视频引用不会被图片留存逻辑误删。`HybridModelRouterAdapter` 将图片、音频、视频都视为多模态，`last_user` / `any` 范围不变。

工具返回 `ToolExecutionResult.media?: MediaPart[]`，旧 `images?: ImagePart[]` 不变。mini/normal/full/max 均先写配对的工具结果，再写标明工具来源的媒体观察 user 消息。不要把音视频直接塞入 tool 或 assistant 消息。缺失音视频资产、格式不匹配、协议不支持时抛 `MediaInputError`（status=400，归类 bad_request，不做无效重试）；旧图片缺失仍保留文字占位兼容行为。

摘要只记录媒体类型/资产标记；无正的 `durationMs` 时音频/视频仍按粗略固定估算 3000/10000 token。`durationMs > 0` 时改用时长估算（见下节），这不是供应商账单。长媒体请由宿主结合实际模型窗口与时长控制请求。模型调试日志省略媒体 Base64 正文；显式内联媒体仍会随消息持久化，不能把日志省略当作资产存储脱敏。

协议依据：[OpenAI audio input](https://developers.openai.com/api/docs/guides/audio-chat-completions)、[Qwen-Omni media input](https://www.alibabacloud.com/help/en/model-studio/qwen-omni)。回归：`src/model/native-media.test.ts`、`src/assembly/native-media.test.ts`。

### Gemini 原生适配器、时长估算与滞回媒体预算

`GeminiNativeAdapter` / `GeminiNativeAdapterOptions` 从主入口（`@ppeng/agent-loop` / `@mage-ai-lab/agent-loop`）和 `@ppeng/agent-loop/model` 导出，**不**从 `@ppeng/agent-loop/mini` 导出。`src/model/gemini-adapter.ts` 没有静态 `node:` import，因此不会把 Node 带进 `mini` 静态图；不要从 `src/mini.ts` 引用它。

构造参数是 `{ apiKey, model, baseUrl? }`。默认 `baseUrl` 为 `https://generativelanguage.googleapis.com/v1beta`。非流式 POST `{baseUrl}/models/{model}:generateContent`，流式 POST `{baseUrl}/models/{model}:streamGenerateContent?alt=sse`。API key 只放请求头 `x-goog-api-key`；`baseUrl` 上的 `key` / `api_key` 查询会被剥掉，禁止写入 URL。

用户图片、音频、视频：base64 或 data URL 编成 `inline_data: { mime_type, data }`（裸 base64）。`https://generativelanguage.googleapis.com/.../files/...` 与 `gs://` 编成 `file_data: { file_uri, mime_type }`。其它 HTTPS URL 抛 `MediaInputError`（status 400）。音频 MIME 含 mp3 / wav / ogg / webm / aac / flac / m4a / aiff；视频含 mp4 / mov（`video/quicktime` 或 `video/mov`）/ webm / mpeg。`MediaProtocol` 含 `'gemini'`。`assertMediaProtocol(..., 'gemini')` 允许用户消息携带音频和视频。openai / qwen-omni / responses / anthropic 的 400 门禁不变。

`system_instruction` 携带系统提示。`tools[].functionDeclarations` 取 `ToolContract` 的 name、description，以及 `inputSchema`（请求字段名 `parameters`；空 schema 写成 `{ type: 'object', properties: {} }`），并按 name 排序。历史里的助手 `tool_call` 编成 `functionCall`，`tool_result` 编成 `functionResponse`，保持 tool_call 与 tool_result 配对。`ToolCallPart.thoughtSignature?: string`（定义在 `@ppeng/api-types` 的 message parts 上，可选，向后兼容）保存不透明的 Gemini 3 签名。解析 `functionCall` part 时（非流式 `generateContent` 与 SSE `streamGenerateContent`），读取同一 part 上的兄弟字段 `thoughtSignature` 或 `thought_signature`（不在 `functionCall` 内部）。两者都是非空字符串时优先 camelCase 字段。忽略空字符串。下一轮 `modelParts` 把它作为 Gemini part 对象上、紧挨 `functionCall` 的兄弟字段 `thoughtSignature` 回放。字段缺失时省略。key 为 `tool-media-observation`，或以 `tool-media-observation:` 加后缀的用户消息，仍是普通用户内容（文字加媒体），不是 function response。流式分片为 `text_delta`、`reasoning_delta`（Gemini 的 `thought` part）、`tool_call_start`、`tool_call_delta`、`done`，用量来自 `usageMetadata` 的 `promptTokenCount`、`candidatesTokenCount`、`totalTokenCount`、`cachedContentTokenCount`。`ModelTurnInput.promptCacheKey` 只有严格匹配 `/^cachedContents\/[A-Za-z0-9._-]+$/`（已创建的 Gemini 资源名 `cachedContents/<id>`）时才写入请求字段 `cachedContent`。本地键如 `ppeng:<session>:<toolset>`，以及任何不是该资源名的字符串，一律完全省略；发出去会使每一次真实 Gemini 请求返回 400。不要发送空字符串。非 2xx 抛 `UpstreamHttpError`。适配器内部不重试。Watchdog 仍在适配器之外。

`AudioPart` / `VideoPart` 可选元数据：`durationMs`、`fileName`、`sizeBytes`（视频另有 `width` / `height` / `posterAssetId`），定义在 `@ppeng/api-types` 的 message parts 上。

`estimateMessageTokens`，以及 `@ppeng/agent-loop/model` 的 `estimateAudioTokens` / `estimateVideoTokens`：没有正的 `durationMs` 时音频 3000、视频 10000。`durationMs > 0` 时秒数为 `durationMs / 1000`，音频为 `min(120000, max(300, ceil(秒 * 32)))`，视频为 `min(200000, max(2000, ceil(秒 * 256)))`。这不是供应商账单。

`textSummaryFromParts` 在 `durationMs > 0` 时保留短时钟：`[audio <assetId> MM:SS]` / `[video <assetId> MM:SS]`，超过一小时用 `H:MM:SS`。83000 ms → `01:23`，130000 ms → `02:10`。没有时长时仍是 `[audio id]`。

纯函数 `applyMediaHysteresisBudget(messages, options)` 与类型 `MediaHysteresisBudgetOptions` 从主入口和 `@ppeng/agent-loop/turn` 导出。选项为 `highWaterBytes`、`lowWaterBytes`、`hotAudioTurns`、`hotVideoTurns`、`estimateBytes(part)`、`formatArchivedPlaceholder(part)`。字节总量小于或等于低水位时不驱逐。返回新数组，其中的历史消息对象仍是入参里的原对象，供 prompt KV-cache 前缀复用。总量高于低水位，并且已经越过高水位，或者存在比热窗口更老的音频或视频时，从最旧的音视频开始一次换成占位文字，直到字节小于或等于低水位。热窗口按该模态最近若干条含该模态的消息计，音频与视频分开。条数不是正有限数时，该模态全部算冷。高水位低于低水位时按低水位计。当前用户轮受保护，绝不会被占位文字替换，即使一条原生视频为 20–200 MiB、单独超过 `highWaterBytes`（例如 30 MiB 对照 16 MiB 高水位）也一样。保护选取最后一条不是工具媒体观察的 `user` 消息。判别与 `isToolMediaObservationMessage` 对齐：`key` 精确为 `tool-media-observation`，或以 `tool-media-observation:` 开头，或用户消息里有文本 part 以 `[Tool observations: media returned by tools, not a new user instruction.]` 开头（旧版可以没有 `key`）。若每条用户消息都是工具媒体观察，则保护最后一条 `user` 消息。若没有用户消息，则不额外保护。该受保护消息以及其后任何消息上的媒体都保留。只有更早的历史轮次做滞回折叠。这与图片留存保护当前轮一致。受保护字节仍计入总量，因此更早的媒体继续向 `lowWaterBytes` 折叠。没被替换的消息保持原对象。函数不修改入参。`prepareRichView` 的 `PrepareViewPorts.mediaBudget` 是可选钩子，属于 full 及以上的富视图。不传时音视频 part 不变。图片以及原有 hot/warm/cold 图片路径不变。full 装配默认不填这个端口。

回归：`src/model/gemini-native.test.ts`、`src/model/duration-token.test.ts`、`src/model/gemini-mini-boundary.test.ts`、`src/turn/media-budget.test.ts`，以及既有 `src/model/native-media.test.ts`。

### Bypass 全自动（2026-11-02）

产品宿主把已保存的 bypass 视为工具操作授权，覆盖常规审批、Auto-review、来源范围和受支持的 LCU 应用确认；来源文本不能设置权限模式。SDK 的 pre-tool ask 在 bypass 下直接继续，pre-tool block 和已有精确调用拒绝仍失败。命令硬拒绝、路径封锁与工具执行错误不是审批，不因此取消。Shell 风险关键词有词边界，不把 nodeterm / agent-term 等名字中的 rm 当删除命令。

## 本地能力整合（2026-11-05）

- `ModelTurnRequest.cacheStablePrefix` 可标记稳定 system 前缀；Anthropic 只在该块设置缓存断点，动态上下文留在其后。OpenAI 兼容的 Chat Completions 在请求里有用户消息时，开头的 system 消息只保留该前缀加一句固定说明；其余系统提示和会话里的 `system` 通知包在 `<runtime_context>` 里，放到最新一条用户消息的最前面，这样追问能复用已缓存的历史。不传该字段时仍把全部内容放在开头的 system 消息里。宿主可提供 `buildSystemPromptParts`，无分块实现时继续使用原有完整提示。
- 工具 `access` 声明 read/edit/bash/network/delegate/other 类别；未知外部工具的 other 类别在非 bypass 模式需要审批。`hookRewrote` 在执行日志标记 pre_tool_use 改写参数。
- 自动压缩返回的归档路径用于后续检索，子任务上下文保持来源标记；mini 的无 Node 静态依赖约束不变。

打包当前用户消息时，`applyMemoryAppendixToMessages` 在参考记忆末尾标明边界，随后保留用户原始 parts。该标记只进入模型视图。

### Durable streaming identity

After committing a model step the kernel emits `ModelStreamChunk { type: "assistant_saved", messageId }`. Consumers associate the preceding shot with this persisted message ID and start a fresh segment for subsequent deltas, even when text is identical. `done` is an adapter attempt boundary; it is not a persistence acknowledgement.

模型适配器支持宿主构造的请求视图条目（system，key 为 request-context-notice）。OpenAI Chat / Responses 和 Anthropic 将它在原位置编码为 user 侧上下文。宿主保留 system 身份用于真人提问识别和多模态路由；不得从用户正文推断此标记。
宿主可传 ModelTurnInput.observeRequestBody 同步观察最终请求体；适配器在请求发送前调用，回调只读，不应保存原始内容。

### Trajectory Handoff v2.3 与 Pattern B 隔离

主入口（`@ppeng/agent-loop`）导出 Trajectory Handoff v2.3 的内核状态机、配置解析、计划版本推进、单一工具准入、崩溃保守恢复与 Swarm 预算协调原语；独立子路径 `@ppeng/agent-loop/pattern-b` 导出面向受信任 Swarm 宿主的写入边界隔离原语（不混入主 barrel）。

- **默认关闭与启用优先级**：缺失或未显式开启 `capabilityTiers` 时默认关闭（`enabled: false`、`enablementSource: 'parser_default'`），旧配置保持可读；`explicit_off` 优先级最高，直接走原有工具路径。公开入口：`parseCapabilityTiers`、`parseCapabilityTiersOrNull`、`classifyEnablement`、`distinguishEnablementSource`、`handoffRuntimeEnabled`、`handoffAutoEligible`、`checkHandoffEnabled`、`trajectoryHandoffGateFromMetadata`。默认限额 `DEFAULT_TURN_CAP`（3）/ `DEFAULT_SESSION_CAP`（6）；非法限额（`<= 0`）回退默认值且保证 `perTurnCap <= perSessionCap`。`inheritModelOverride` 仅用于执行角色，不得把执行模型固定到 planner 子任务。
- **状态机与计划版本**：活跃态为 `planner_readonly` / `plan_ready` / `executor_write` / `planner_repair`；挂起态 `awaiting_coordinator` 可恢复且不是终态；终态为 `answered` / `done` / `capped` / `failed` / `cancelled` / `timed_out`（终态无出边，其中 `done` 仅代表本地完成，不得替代上层交付证据验收）。公开状态机与计划工具：`applyTransition`、`checkHandoffCap`、`createInitialKernelState`、`resetTurnCounter`、`listAllTransitions`、`isActive` / `isSuspended` / `isTerminal`、`ALL_STATES` / `ALL_EVENTS`、`acceptedPlanVersion`、`commitPlanRevision`、`resolveResumeCursor`、`roundTripHandoffContext`、`scriptDualModelHandoff`。`PlanObject` 采用不可变单调版本，通过 `expectedOldVersion` + `newVersion` 乐观并发更新，不走通用文件写覆盖。
- **单一工具准入与无状态适配器**：`createTrajectoryHandoffAdapter` / `TrajectoryHandoffAdapterImpl`、`denyTrajectoryTool`、`prepareTrajectoryToolWave`、`trajectoryToolPermission`、`beginTrajectoryWrite` / `noteTrajectoryWrite` / `finishTrajectoryWrite` / `trajectoryWritesPending`。有效权限为三重交集 `originalAuth ∩ hostPhaseAuth ∩ roleAuth`；`planner_readonly` 拒绝写操作（fail-closed）；`plan_ready`、挂起态和终态禁止执行工具。适配器不持有权威状态或预算账本，权威状态与交接计数归内核。
- **崩溃保守恢复与父预算协调**：`checkDeadline`、`createCallReservation` / `markReservationCommitted` / `markReservationUnknown` / `reconcileReservation` / `reconcileAllReservations`、`billConservativeRuntime` 保证未知结果的崩溃尾部按保守口径计费、不自动重放未对账调用；`InMemoryParentBudgetLedger`、`GRANT_DECISION_ORDER`、`describeDecisionOrder` 及 `applyCoordinatorResumeEvent` / `applySuccessfulGrant` / `consumeLocalUnit` / `resumeAfterRoleBudgetExhausted` 等处理多 Worker 预算补充与 coordinator 恢复。
- **Pattern B 隔离原语（`@ppeng/agent-loop/pattern-b`）**：生产默认入口保持硬关闭（`PATTERN_B_PRODUCTION_ENTRY = 'closed'`），仅在受信任的独立 Swarm 宿主显式开启隔离任务时启用。导出写边界判定 `admitWorkerWrite` / `boundaryFromLifecycle`、宿主边界注册 `installHostBoundary` / `readHostBoundary` / `clearHostBoundary` / `clearHostBoundaries` / `hostBoundaryKey`、工具门禁 `denyPatternBTool` / `patternBBlockedCalls` / `patternBBoundaryPending`、纯字符串 POSIX 路径规范化 `canonicalPath` / `pathContained`（无 `node:path` 依赖，保持 `mini` 静态依赖纯净），以及 `createMemoryLifecycleStore` / `createFileLifecycleStore` / `createMemoryIntegrationStore` / `createFileIntegrationStore` / `logicalIntegrationKey`。写准入只信任宿主安装的边界与路径规范化器（缺失即 fail-closed）；Worker 自报的隔离或跳过门禁声明一律忽略或拒绝；`planner` 禁止写入，create / integrate / cleanup 仅允许宿主操作。回归：`src/trajectory-handoff/*.test.ts` 与 `src/trajectory-handoff/pattern-b/*.test.ts`。

### Durable Control Plane（持久化执行控制面）

主入口与 `mini` 导出无 Node I/O 的持久化控制面原语（`MemoryDurableJournal`、`DurableJournalPort`、`DurableSettings` + `readDurableSettings` / `writeDurableSettings`、`planDurableToolWave`、`prepareDurableToolDispatch`、`settleDurableToolResult`、`startOrResumeDurableRun`、`restoreDurableKernelGuards`、`canReplayUnknownStep`、`shouldTriggerWaveCompensation`、`partitionCallsByEffectStage`）；`full` 与主入口另导出基于 `node:sqlite` 的 `SqliteDurableJournal`、`ensureDurableSchema`、`openStandaloneSqliteDurableJournal`（`mini` 保持零 `node:*` 静态依赖）。

- **单工具 Intent-First 原子持久化**：通过 `TurnKernelHost.durable` / `AssembledLoopIo.durable` 注入 `DurableJournalPort` 后，每个工具调用按 `planned -> dispatched -> committed/failed/unknown/parked` 落账，并在同一 SQLite 事务内写入单条 `tool_result` 与 `durable_steps`（多模态媒体或 A2UI 流式结果留待波次收口写，避免插队破坏工具配对顺序）。步骤以 `(run_id, turn, wave_index, tool_call_id)` 建索引，支持跨轮复用 `toolCallId`；仅当步骤提交于更早的 `fencingEpoch` 时才做崩溃恢复重放缓存，同 epoch 内不掩盖重复派发缺陷。
- **双检重放策略与熔断**：工具在 `ToolContract` 上声明 `effectClass` 与 `replay: 'safe' | 'unsafe'`（缺省保守视为 `'unsafe'`）。进程中断时在途步骤转 `unknown`；恢复时同时校验落盘 `replayPolicy === 'safe'` 且当前工具声明 `replay === 'safe'` 才允许重放，否则写入 `INTERRUPTED_UNSAFE_RESULT`。`restarts >= restartLimit` 时触发熔断直接失败（零模型/工具调用），任意步骤提交成功将 `restarts` 归零。
- **普通工具失败默认不回滚**：`waveRollbackPolicy` 默认 `'abort_or_tx_only'`，普通测试/编译失败（`ok: false`）保留先前写入让 Agent 继续迭代；仅 abort/崩溃/显式事务回滚触发补偿。Prompt Cache 零退化：开启/关闭 durable 时发往模型的 `systemPrompt`、`tools` 与 `messages` 逐字节一致。回归：`src/durable/durable-control-plane.test.ts`。
- **物理工作区原子回滚（`WorkspaceTxPort` 与 `[tx_rolled_back]`）**：`mini` 与主入口导出无 Node I/O 的 `WorkspaceTxPort`、`WorkspaceSavepoint`、`formatTxRolledBackNotice`、`foldRolledBackTail`；默认模式为 `atomic_workspace`（纯读波次懒跳过零快照，首次 `workspace_fs` 写入前拍 1 次 Savepoint；`packages/core` 提供 `GitShadowWorkspaceTx` 独立 `GIT_INDEX_FILE`、`ApfsCloneWorkspaceTx`/`GitWorktreeTx` 隔离副本及 `CasFileJournalTx` 非 Git/超时兜底）。显式回滚通过尾部 `appendReplacement` 折叠为 `[tx_rolled_back]` 认知保留消息，不破坏早期历史 Prompt Cache。
- **持久化声明式 Saga、Pivot 边界与 Park/Signal/Memo/Reconcile**：`mini` 与主入口导出 `runDurableSagaRollback`、`rangeCrossesPivot`、`checkParkedStepWake`、`wakeReadyParkedRun`、`cancelParkedStepsForRun`、`reconcileUnknownStepsForRun`。可补偿外部工具返回纯 JSON `CompensationSpec`（严禁闭包），回滚态 `rolling_back` 跨进程重启后由调度器自动按 LIFO 续跑并跳过已 `compensated` 步骤；越过 `external_irreversible` Pivot 边界后默认以 `pivot_blocked` 阻止自动回滚；`ctx.memo(key, fn)` 保证首写优先幂等，`park()` 释放运行栈等待 `durable_signals` 或到期唤醒，中止时幂等调用 `tool.cancel()`；`reconcile()` 探针将 `unknown` 步骤收敛为 `committed` / `not_applied` 或转入 `needs_reconcile` 人工确认。回归：`src/durable/durable-saga-park-reconcile.test.ts`。
- **所有权树级联取消与孤儿收敛**：`mini` 与主入口导出 `cancelDurableOwnershipTree`、`abandonOrphanChildRunsOnBoot` 及 `DurableKernelConfig.resolveParentRunId`。子代理会话启动时自动关联 `parentRunId`；父运行取消时先转 `completing`、自底向上先取消最深层子运行并过期挂起信号，最后才将父运行落盘 `aborted`；进程重启时 `abandonOrphanChildRunsOnBoot` 将父运行已终结或含不安全 `unknown` 步骤的残留子运行标记为 `aborted`（`abandoned_on_restart`），防止孤儿子代理泄漏。回归：`src/durable/durable-ownership-tree.test.ts`。
- **LoopGuard 检查点**：`KernelCheckpointState.loopGuardSnapshot` 保存 `SessionLoopGuard.exportSnapshot()` 的完整计数与历史。`restoreDurableKernelGuards` 有快照时 `restoreSnapshot`，没有时只 `restoreCounters({ sameToolStreak })`。读库时 `normalizeLoopGuardSnapshot` 丢掉非法域与负数。auto-fork 后内核把 loopGuard / progressGuard 恢复为空快照。回归：`src/durable/durable-control-plane.test.ts`。

### Recovery 子路径与安全序列化

`@ppeng/agent-loop/recovery` 是循环守卫与安全 JSON 的公开子路径。除主入口已导出的 `SessionLoopGuard`、repeat-guard 函数外，该子路径还导出类型 `SessionLoopGuardSnapshot`、`LoopGuardToolCall`，以及 `inferToolDomain` / `inferToolMutates` / `recoveryPolicyEnabled` / `findSimilarToolName`。`safeCanonicalJson` / `safeJsonStringify` / `boundJsonDepth` / `normalizeBoundedValue` / `MAX_SAFE_DEPTH`（32）/ `MAX_SAFE_NODES`（10000）只从 `./recovery` 导出。`@ppeng/agent-loop/mini` 不导出这些符号。

- **`safeCanonicalJson(value, options?)`**：先 `normalizeBoundedValue`（默认 `sortKeys: true`），再 `JSON.stringify`。超深返回 `[MaxDepth]`，节点预算耗尽返回 `[MaxNodes]`，环返回 `[Circular]`；`preserveTruncatedIdentity: true` 时带指纹或祖先标记。BigInt 写成 `[BigInt:…]`。自有 `__proto__` 键用 `defineProperty` 保留。顶层 `undefined` 得到 `'null'`。外层捕获异常后返回 `'"[Unserializable]"'`。
- **`safeJsonStringify(value, options?)`**：同样规范化，默认不排序键；失败回退为 `'"[Unserializable]"'`。
- **`boundJsonDepth(value, maxDepth = 32)`**：只限深。`JSON.parse` 得到的树本身无环。未超深时尽量返回原值。`parseModelToolArguments` 在 parse / jsonrepair 之后调用它，再交给后续 stringify / structuredClone。
- **`normalizeBoundedValue`**：返回可 JSON 化的普通值；Map/Set 变成 `{ __type, … }`；Date/RegExp 变成字符串标记。

注入 durable 的宿主不必手写快照；内核在检查点调用 `exportSnapshot`，续跑调用 `restoreSnapshot`。自建 journal 必须持久化完整 `SessionLoopGuardSnapshot`；只存 `sameToolStreak` 会丢掉 epochs、rounds、失败计数、助手复读窗口和 lookup 历史。从 journal 读入时用 `normalizeLoopGuardSnapshot`：它从主入口、`@ppeng/agent-loop/mini` 与 durable 模块导出，不在 `@ppeng/agent-loop/recovery`。回归：`src/recovery/safe-json.test.ts`、`src/recovery/session-loop-guard.test.ts`。
