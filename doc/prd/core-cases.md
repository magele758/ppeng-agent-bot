<!-- 本文件由 scripts/prd/build-catalog.mjs 生成，不要手改。改验收规格、现状章节的依据或核心用例后重新运行该脚本。 -->

# 核心用例

领域包没有单独的验收规格，可选交互卡片默认关闭所以不进核心用例。演进不是日常入口由运维页规格证明。

这些是人能走完的路径。每条只点名已经实现、并且已有测试的功能。只跑这些测试：

```bash
node scripts/prd/core-cases.mjs --list
node scripts/prd/core-cases.mjs
```

## 打开产品落在默认 Bot，旧的普通会话还在

`default-entry`

入口 `#/bot` · 常用叫法 左侧边栏、首页、Bot 名册、sidebar

实现入口 [apps/web-console/lib/nav.ts](../../apps/web-console/lib/nav.ts)、[apps/web-console/components/BotFunctionalGroups.tsx](../../apps/web-console/components/BotFunctionalGroups.tsx)

回归 `node scripts/prd/core-cases.mjs --case default-entry`

对应现状：[产品是什么](current/01-product.md)、[Bot、名册与工作台](current/02-bots-and-workspace.md)

- `single-host-bot-completion` 单机 Bot 工作收尾与默认入口
- `bots` Bot 名册、互发消息与权限
- `bot-entry-simplification` Bot 创建入口统一与管理页面职责拆分

## 一只 Bot 一条主对话，压缩和换模型都不另开

`forever-chat`

入口 `#/bot` · 常用叫法 主对话、长会话、上下文压缩、compact

实现入口 [apps/web-console/components/ChatFeedWindow.tsx](../../apps/web-console/components/ChatFeedWindow.tsx)、[packages/core/src/session/bot-compact-policy.ts](../../packages/core/src/session/bot-compact-policy.ts)

回归 `node scripts/prd/core-cases.mjs --case forever-chat`

对应现状：[主对话](current/03-conversation.md)

- `bot-forever-chat` Bot 永久主会话命令
- `bot-dual-compact` 规范 Bot 会话的双阈值压缩
- `bot-window-compact` 规范 Bot 按真实模型窗口的一半和 85% 压缩

## 发出的话马上出现、忙时还能插话、下一句建议要按 Tab 才采纳

`speak-while-busy`

入口 `#/bot` · 常用叫法 插话、输入框、steer、输入建议、实时语音、全双工语音、fish-realtime

实现入口 [apps/web-console/components/PlayPanel.tsx](../../apps/web-console/components/PlayPanel.tsx)、[apps/daemon/src/steer-request.ts](../../apps/daemon/src/steer-request.ts)、[apps/daemon/src/realtime-voice-bridge.ts](../../apps/daemon/src/realtime-voice-bridge.ts)、[apps/web-console/components/RealtimeVoiceBar.tsx](../../apps/web-console/components/RealtimeVoiceBar.tsx)

回归 `node scripts/prd/core-cases.mjs --case speak-while-busy`

对应现状：[主对话](current/03-conversation.md)

- `bot-immediate-steer` Bot 回合中直接插入并转向
- `bot-input-suggestion` Bot 输入框下一句建议
- `session-recap` 会话末尾回顾
- `realtime-voice` 接入全双工实时音频模型（OpenAI Realtime GA / fish-realtime）

## 目标没达到不能显示完成，子任务结果回到原来的目标

`goal-done-means-done`

入口 `#/bot` · 常用叫法 目标面板、子任务、完成判定、goals、运行中目标控制

实现入口 [apps/web-console/components/bot-work/BotGoals.tsx](../../apps/web-console/components/bot-work/BotGoals.tsx)、[apps/web-console/components/bot-work/BotGoalStackControls.tsx](../../apps/web-console/components/bot-work/BotGoalStackControls.tsx)、[apps/web-console/components/bot-work/bot-goals.css](../../apps/web-console/components/bot-work/bot-goals.css)、[apps/web-console/components/bot-work/bot-work.css](../../apps/web-console/components/bot-work/bot-work.css)、[apps/web-console/components/bot-work/bot-goals.layout.test.ts](../../apps/web-console/components/bot-work/bot-goals.layout.test.ts)、[packages/core/src/bots/goals/service.ts](../../packages/core/src/bots/goals/service.ts)、[packages/core/src/bots/goals/running-control.ts](../../packages/core/src/bots/goals/running-control.ts)、[apps/daemon/src/routes/sessions.ts](../../apps/daemon/src/routes/sessions.ts)、[apps/web-console/lib/running-goal-control.ts](../../apps/web-console/lib/running-goal-control.ts)、[packages/core/test/bot-running-goal-control.test.js](../../packages/core/test/bot-running-goal-control.test.js)、[apps/daemon/test/running-goal-control-http.test.ts](../../apps/daemon/test/running-goal-control-http.test.ts)、[apps/web-console/lib/running-goal-control.test.ts](../../apps/web-console/lib/running-goal-control.test.ts)

回归 `node scripts/prd/core-cases.mjs --case goal-done-means-done`

对应现状：[目标、协作与外部软件](current/04-goals-and-collaboration.md)

- `unified-bot-goal-lifecycle` 统一 Bot 目标生命周期与归档展示
- `bot-goal-result-return` 子执行结果回到原目标并收口
- `bot-multi-goal-coordination` Bot 多目标持续执行与自动选择执行方式
- `bot-commander-task-stack` Bot 主从任务栈与短编号调控
- `bot-running-goal-control` Bot 运行中全面打通目标控制
- `bot-goals-panel-layout` 目标与进展面板布局与表单控件对齐
- `idle-bot-goal-scheduler` 空闲 Bot 的目标历史不阻塞 Lab
- `bot-goal-review-continuation-guard` Bot 目标轮内续跑防复读、跨话题隔离与只读检索免挂后台任务

## 群里只有被点到的才发言

`room-speaks-when-picked`

入口 `#/bot` · 常用叫法 群聊、群成员、点名、room

实现入口 [apps/web-console/components/bot-work/BotRooms.tsx](../../apps/web-console/components/bot-work/BotRooms.tsx)、[apps/web-console/components/play-group/RoomMemberDrawer.tsx](../../apps/web-console/components/play-group/RoomMemberDrawer.tsx)

回归 `node scripts/prd/core-cases.mjs --case room-speaks-when-picked`

对应现状：[目标、协作与外部软件](current/04-goals-and-collaboration.md)

- `bot-room-speaker-pick` 群聊按贴题程度决定谁开口
- `bot-rooms` 多 Bot 群会话与可靠发言

## 待批准停在对话里等人决定，超时未批不执行

`approval-and-failure`

入口 `#/bot` · 常用叫法 待审批、批准、超时、approval

实现入口 [apps/web-console/components/ApprovalBanner.tsx](../../apps/web-console/components/ApprovalBanner.tsx)、[apps/web-console/lib/approval-feed.ts](../../apps/web-console/lib/approval-feed.ts)

回归 `node scripts/prd/core-cases.mjs --case approval-and-failure`

对应现状：[安全、模型与运行方式](current/06-safety-and-runtime.md)

- `chat-approval-inline` 待审批嵌在对话流里
- `bot-goal-nested-approval` 目标子任务的待批准出现在主对话
- `unattended-approval-expiry` 无人值守审批超时拒绝

## 技能和定时任务的结果留在这只 Bot 上

`skills-and-routines`

入口 `#/bot` · 常用叫法 技能共享、定时任务、routines、skills

实现入口 [apps/web-console/components/BotSkillSharing.tsx](../../apps/web-console/components/BotSkillSharing.tsx)、[apps/web-console/components/RoutineSchedule.tsx](../../apps/web-console/components/RoutineSchedule.tsx)

回归 `node scripts/prd/core-cases.mjs --case skills-and-routines`

对应现状：[记忆、技能与定时任务](current/05-memory-skills-routines.md)

- `bot-scoped-skill-sharing` Bot 私有技能沉淀与指定 Bot 共享
- `bot-default-skills` Bot 默认加载技能与仅手动触发技能兼容
- `bot-skill-explicit-and-save-ux` Bot 默认技能保存反馈与明文显式调用仅手动技能
- `bot-routine-main-session` Bot 定时任务跟自己的会话走
- `daydream-idle-history` 每日复盘空闲时不反复读取历史
- `agent-skill-management` Agent 在对话中管理自身技能

## 运维页能看服务和自愈，没有演进入口；工具默认按层提供，不是一次全给

`ops-without-evolution`

入口 `#/settings/ops/health` · 常用叫法 运维、服务健康、自愈、Magpie、模型缓存命中率、health

实现入口 [apps/web-console/components/sections/ops/OpsSection.tsx](../../apps/web-console/components/sections/ops/OpsSection.tsx)、[apps/web-console/components/sections/ops/MagpieCacheHealth.tsx](../../apps/web-console/components/sections/ops/MagpieCacheHealth.tsx)、[apps/web-console/lib/nav.ts](../../apps/web-console/lib/nav.ts)

回归 `node scripts/prd/core-cases.mjs --case ops-without-evolution`

对应现状：[自愈、演进与平台能力](current/07-evolution-and-platform.md)

- `ops-console` 运维页：系统健康总览与轨迹浏览
- `magpie-cache-monitor` 监控本机 Lab 的实际模型缓存命中率
- `tool-exposure-tiers` 工具三层分类与独立的渐进和全量提供方式

## 流式回复期间切换 Bot，聊天记录和发送目标跟随当前会话

`bot-switch`

入口 `#/bot` · 常用叫法 左侧边栏、切换会话、串线、消息错投、bot switch

实现入口 [apps/web-console/components/BotFunctionalGroups.tsx](../../apps/web-console/components/BotFunctionalGroups.tsx)、[apps/web-console/components/usePlayChat.ts](../../apps/web-console/components/usePlayChat.ts)、[apps/web-console/components/PlayPanel.tsx](../../apps/web-console/components/PlayPanel.tsx)

回归 `node scripts/prd/core-cases.mjs --case bot-switch`

探索 `pnpm run test:stability:bots`

对应现状：[主对话](current/03-conversation.md)

- `bot-switch-live-turn` 切换 Bot 后主画面离开上一场进行中的对话
- `bombadil-bot-stability` Bot 切换稳定性探索

## 附件默认无大小限制流式落盘，压缩与重启后仍可翻阅，分支独立保存，同一用户可在新会话召回记忆

`chat-attachments-multiturn`

入口 `#/chat` · 常用叫法 附件、大文件上传、Excel、Word、PDF、多轮提取、attachments、事项 1、多图、图片重开、会话分支、跨会话记忆

实现入口 [apps/web-console/components/useChatAttachments.ts](../../apps/web-console/components/useChatAttachments.ts)、[packages/core/src/ingestion/attachment-ingest-service.ts](../../packages/core/src/ingestion/attachment-ingest-service.ts)、[packages/core/src/ingestion/head/index.ts](../../packages/core/src/ingestion/head/index.ts)、[packages/core/src/tools/chat-attachment-tool.ts](../../packages/core/src/tools/chat-attachment-tool.ts)、[packages/core/src/tools/search-chat-attachment-tool.ts](../../packages/core/src/tools/search-chat-attachment-tool.ts)、[apps/daemon/src/routes/sessions.ts](../../apps/daemon/src/routes/sessions.ts)、[packages/core/src/memory/memory-turn-end.ts](../../packages/core/src/memory/memory-turn-end.ts)

回归 `node scripts/prd/core-cases.mjs --case chat-attachments-multiturn`

对应现状：[主对话](current/03-conversation.md)、[记忆、技能与定时任务](current/05-memory-skills-routines.md)

- `chat-file-originals` 普通对话与单 Bot 的混合附件和原件追问
- `unlimited-file-multiturn-extract` 大文件无大小限制流式上传与多轮按需内容提取
- `file-multiimage-session-memory` 文件上传、多图、会话与跨会话记忆
