<!-- 本文件由 scripts/prd/build-catalog.mjs 生成，不要手改。改验收规格、现状章节的依据或核心用例后重新运行该脚本。 -->

# 现状章节与验收对照

每一章只列出它点名、并且已经实现的规格，以及标题里带有该规格验收标签的测试。草稿、已批准未实现、已取消，和还没有规格的方向，不记为已覆盖。一条规格可以出现在多章里。

## 产品是什么

现状：`doc/prd/current/01-product.md`

点名来自：`doc/bot/01-product.md`

### bot-autonomous-execution-coverage

Bot 自动选择并完整承接原有执行能力

- `packages/core/test/bot-autonomous-execution.test.js`
- `packages/core/test/bot-autonomous-lifecycle.test.js`

### bot-entry-simplification

Bot 创建入口统一与管理页面职责拆分

- `e2e/bot-creation-appearance.spec.ts`
- `e2e/bot-sidebar-groups.spec.ts`
- `e2e/bot-tasks-ui.spec.ts`

### bots

Bot 名册、互发消息与权限

- `e2e/bot-policy-and-settings.spec.ts`
- `packages/core/test/bot-memory-namespace.test.js`
- `packages/core/test/bot-model-override.test.js`
- `packages/core/test/bots.test.js`
- `packages/core/test/legacy-bots-migration.test.js`
- `packages/core/test/message-agent-runtime.test.js`
- `packages/core/test/message-agent.test.js`
- `scripts/test/schema-migration-snapshots.test.mjs`
- `scripts/test/session-bot-policy-routes.test.mjs`

## Bot、名册与工作台

现状：`doc/prd/current/02-bots-and-workspace.md`

点名来自：`doc/bot/02-identity.md`、`doc/bot/03-workspace.md`

### bot-activity-open-session

活动卡点击打开所属会话

- `apps/web-console/components/BotActivityList.test.ts`
- `apps/web-console/lib/bot-activity.test.ts`
- `packages/core/test/bot-activity.test.js`

### bot-activity-rail

Lab activity rail 展示 Bot 在途工作，并按 owner 隔离

- `packages/core/test/bot-activity.test.js`

### bot-chat-header

Bot 对话头部只显示名字、活脸和权限入口

- `apps/web-console/lib/bot-chat-header.test.ts`

### bot-child-task-chat-entry

普通会话列表里的 Bot 子任务入口

- `apps/web-console/components/SessionListRow.child-task.test.ts`
- `apps/web-console/lib/bot-child-tasks.test.ts`
- `apps/web-console/lib/session-row.test.ts`

### bot-child-task-stream-entry

主对话流里的子任务入口

- `apps/web-console/components/BotChildTaskStreamEntry.test.ts`
- `apps/web-console/lib/bot-child-task-stream.test.ts`

### bot-coaching-loop

Bot 行为契约与有证据的经验沉淀

- `apps/daemon/test/bot-coaching.test.ts`
- `packages/core/test/bot-coaching.test.js`
- `packages/core/test/product-admin-tools.test.js`

### bot-coaching-playbook

项目内置 Bot 调教流程

- `packages/core/test/bot-coaching-playbook.test.js`

### bot-console-selection

切换 Bot 时显示当前会话，开发态仍能载入默认 Bot

- `apps/web-console/lib/bot-console-selection.test.ts`

### bot-create-named-tools

对话里能用 create_bot 和 create_room 创建

- `packages/core/test/product-admin-tools.test.js`

### bot-detail-child-tasks-tab

子任务改到详情页签

- `apps/web-console/components/BotDetailMenu.test.ts`

### bot-detail-menu

Bot 对话右侧详情菜单

- `apps/daemon/test/bot-materials.test.ts`
- `apps/web-console/components/BotDetailMenu.test.ts`
- `apps/web-console/lib/bot-detail-menu.test.ts`
- `e2e/bot-skills-daydream-ui.spec.ts`

### bot-detail-skill-management

在 Bot 详情中查看可选技能并管理技能

- `apps/daemon/test/bot-skill-selection.test.ts`
- `e2e/bot-skills-daydream-ui.spec.ts`
- `packages/core/test/agent-skill-management.test.js`

### bot-entry-simplification

Bot 创建入口统一与管理页面职责拆分

- `e2e/bot-creation-appearance.spec.ts`
- `e2e/bot-sidebar-groups.spec.ts`
- `e2e/bot-tasks-ui.spec.ts`

### bot-face-readable-shapes

脸型圆润，列表里能看见表情，干活时更忙

- `apps/web-console/components/BotFace.render.test.ts`
- `apps/web-console/lib/bot-face.test.ts`

### bot-first-task-dismissal

首次任务引导可关闭且不干扰已有对话

- `e2e/bot-first-task-onboarding.spec.ts`

### bot-first-task-new-user

首次任务引导只给新用户看

- `e2e/bot-first-task-onboarding.spec.ts`

### bot-functional-groups

Bot 功能分组、共享范围优先级与头像修复

- `apps/web-console/components/BotFace.render.test.ts`
- `e2e/bot-sidebar-groups.spec.ts`
- `packages/core/test/bot-functional-groups.test.js`
- `packages/core/test/bot-reply-quote.test.js`
- `packages/core/test/bot-room-deletion.test.js`
- `packages/core/test/history-shared-isolation.test.js`
- `packages/core/test/memory-shared-context-isolation.test.js`
- `packages/core/test/session-fork.test.js`
- `scripts/test/bot-functional-group-routes.test.mjs`
- `scripts/test/route-access-contract.test.mjs`

### bot-goals-panel-rules

目标与进展只展示同时在做的多件事

- `apps/daemon/test/bot-goals-panel-rules.test.ts`
- `apps/web-console/components/bot-work/BotGoals.panel.test.ts`
- `packages/core/test/bot-goals-panel-rules.test.js`

### bot-goals-panel-threshold

目标与进展少于两个目标时不展示

- `e2e/bot-goals-ui.spec.ts`

### bot-group-cleanup

删除分组时可一并删除 Bot

- `e2e/bot-sidebar-groups.spec.ts`
- `scripts/test/bot-functional-group-routes.test.mjs`

### bot-group-disclosure-memory

刷新后记住各 Bot 分组的展开状态

- `e2e/bot-sidebar-groups.spec.ts`

### bot-group-drag-only

Bot 侧栏移组仅保留拖拽入口

- `e2e/bot-sidebar-groups.spec.ts`

### bot-mock-interview

内置模拟面试官按指定信息出题、评分并给改进建议

- `packages/core/test/bot-mock-interview.test.js`

### bot-panel-reset

切换 Bot 时重置记忆、暂停开关和软件连接

- `apps/web-console/lib/bot-panel-reset.test.ts`

### bot-pin-area

Bot 列表置顶区

- `apps/web-console/components/BotPinArea.test.ts`
- `apps/web-console/lib/bot-pin-area.test.ts`
- `apps/web-console/lib/bot-pin.test.ts`
- `e2e/bot-sidebar-groups.spec.ts`

### bot-robot-faces

Bot 显示稳定的机器人头像

- `apps/web-console/lib/bot-face.test.ts`

### bot-session-row

单 Bot 会话行显示名字、问题和活体脸

- `apps/web-console/lib/e2e-migrated-contracts.test.ts`
- `apps/web-console/lib/session-row.test.ts`
- `packages/core/test/bot-history-memory.test.js`

### bot-sidebar-routing

Bot 名册入口与主对话一致

- `apps/web-console/lib/bots.test.ts`
- `e2e/bot-sidebar-groups.spec.ts`
- `e2e/chat-history-sidebar.spec.ts`

### bot-skill-panel-layout

Bot 技能面板布局清晰且适应窄屏

- `e2e/bot-skills-daydream-ui.spec.ts`

### bot-switch-live-turn

切换 Bot 后主画面离开上一场进行中的对话

- `apps/web-console/lib/live-turn-session.test.ts`
- `apps/web-console/lib/session-panel-resource.test.ts`
- `e2e/bot-switch-live-turn.spec.ts`

### bot-workspace-interaction-polish

Bot 工作台引用、任务通知、上下文与长会话体验优化

- `apps/web-console/lib/feed-window.test.ts`
- `apps/web-console/lib/reply-end-actions.test.ts`
- `e2e/bot-draft-and-chat-ux.spec.ts`
- `packages/core/test/bot-functional-groups.test.js`
- `packages/core/test/normal-request-budget.test.js`
- `packages/core/test/routine-continuation.test.js`

### bots

Bot 名册、互发消息与权限

- `e2e/bot-policy-and-settings.spec.ts`
- `packages/core/test/bot-memory-namespace.test.js`
- `packages/core/test/bot-model-override.test.js`
- `packages/core/test/bots.test.js`
- `packages/core/test/legacy-bots-migration.test.js`
- `packages/core/test/message-agent-runtime.test.js`
- `packages/core/test/message-agent.test.js`
- `scripts/test/schema-migration-snapshots.test.mjs`
- `scripts/test/session-bot-policy-routes.test.mjs`

### default-super-bot

默认 Super Bot 的状态查看、派工与结果汇总

- `e2e/bot-tasks-ui.spec.ts`
- `e2e/bot-workspace-core.spec.ts`
- `e2e/lab.smoke.spec.ts`
- `packages/core/test/bot-work.test.js`
- `packages/core/test/message-agent.test.js`
- `scripts/test/bot-work-routes.test.mjs`

### functional-group-disclosure

Bot 侧栏功能分组折叠与展开

- `e2e/bot-sidebar-groups.spec.ts`

### low-interference-onboarding-goals

仅向新用户展示首次引导并隐藏少量目标面板

- `e2e/bot-first-task-onboarding.spec.ts`
- `e2e/bot-goals-ui.spec.ts`

### turn-stats-end-time

对话轮次统计显示结束时间

- `apps/web-console/lib/turn-feed-stats.test.ts`

### unowned-legacy-bot

无主旧 Bot 不被打开时认领

- `packages/core/test/message-agent.test.js`
- `packages/core/test/unowned-legacy-bot.test.js`

## 主对话

现状：`doc/prd/current/03-conversation.md`

点名来自：`doc/bot/04-conversation.md`

### bot-browser-notices

Bot 桌面通知

- `e2e/bot-notices-auth.spec.ts`

### bot-chat-image-compatibility

Bot 历史图片兼容与群聊发送恢复

- `apps/web-console/lib/model-errors.test.ts`
- `e2e/bot-draft-and-chat-ux.spec.ts`
- `packages/core/test/bot-rooms.test.js`
- `packages/core/test/image-compatibility.test.js`

### bot-composer-next-hint

Bot 输入框推荐下一句

- `apps/daemon/test/composer-hint.test.ts`
- `apps/web-console/lib/composer-next-hint.test.ts`

### bot-dual-compact

规范 Bot 会话的双阈值压缩

- `packages/core/test/bot-dual-compact.test.js`
- `packages/core/test/multimodal-runtime-context.test.ts`

### bot-followup-cache-prefix

追问时复用上一轮已缓存的对话前缀

- `packages/agent-loop/src/model/chat-cache-prefix.test.ts`
- `packages/core/test/bot-followup-cache-prefix.test.js`

### bot-forever-chat

Bot 永久主会话命令

- `apps/web-console/lib/bot-chat-commands.test.ts`
- `packages/capability-gateway/test/bot-forever-chat.test.js`
- `packages/core/test/bot-forever-chat.test.js`
- `scripts/test/bot-forever-chat-routes.test.mjs`

### bot-human-continuation

Bot忙时接收与连续对话

- `packages/core/test/bot-work.test.js`
- `packages/core/test/human-continuation.test.js`
- `scripts/test/bot-human-continuation.test.mjs`

### bot-immediate-steer

Bot 回合中直接插入并转向

- `apps/daemon/test/loop-steer-policy.test.ts`
- `apps/web-console/lib/running-turn-send.test.ts`
- `packages/agent-loop/src/runtime/agent-loop.test.ts`
- `packages/agent-loop/src/session/steer-ack.test.ts`
- `packages/agent-loop/src/turn/kernel.test.ts`
- `packages/core/test/bot-immediate-steer.test.js`

### bot-input-suggestion

Bot 输入框下一句建议

- `apps/daemon/test/input-suggestion-cache.test.ts`
- `apps/daemon/test/input-suggestion-http.test.ts`
- `apps/web-console/lib/input-suggestion.test.ts`
- `packages/core/test/input-suggestion.test.js`

### bot-input-suggestion-cache

Bot 每轮推荐只生成一次并保留

- `apps/daemon/test/input-suggestion-cache.test.ts`
- `apps/daemon/test/input-suggestion-http.test.ts`
- `e2e/bot-draft-and-chat-ux.spec.ts`

### bot-reply-quote

引用某条 Bot 回复再发消息

- `apps/web-console/components/ReplyQuote.test.ts`
- `e2e/bot-workspace-core.spec.ts`
- `packages/agent-loop/src/session/apply-claimed-inbox.test.ts`
- `packages/agent-loop/src/session/fork-quote.test.ts`
- `packages/agent-loop/src/session/step-inbox-context.test.ts`
- `packages/core/test/bot-reply-quote.test.js`
- `packages/core/test/human-continuation.test.js`
- `packages/core/test/session-fork.test.js`

### bot-sidebar-load

Bot 侧栏按需加载与切换响应

- `e2e/chat-history-sidebar.spec.ts`

### bot-status-polling

工作状态轮询区分慢响应和断线

- `apps/web-console/lib/e2e-migrated-contracts.test.ts`
- `scripts/test/bot-room-models.test.mjs`
- `scripts/test/bot-work-routes.test.mjs`

### bot-steer-visible

Bot 对话里的实时插话马上出现在对话流

- `apps/web-console/lib/feed-window.test.ts`
- `apps/web-console/lib/live-turn-session.test.ts`

### bot-window-compact

规范 Bot 按真实模型窗口的一半和 85% 压缩

- `packages/core/test/bot-dual-compact.test.js`

### bot-working-animation

Bot 工作期间持续动态、列表待机保持活性

- `apps/web-console/components/BotFace.render.test.ts`
- `scripts/test/bot-work-routes.test.mjs`

### lab-startup-request-load

控制台启动时的请求负担

- `apps/daemon/test/session-detail-logs.test.ts`
- `apps/web-console/lib/api.test.ts`
- `apps/web-console/lib/bot-work-state.test.ts`
- `apps/web-console/lib/lab-tick.test.ts`
- `apps/web-console/lib/overview-plan.test.ts`
- `apps/web-console/lib/poll-timer.test.ts`
- `apps/web-console/lib/session-activity.test.ts`

### reply-hover-ended-at

悬停 Bot 回复时显示结束时间

- `apps/web-console/components/ReplyQuote.test.ts`

### session-favorite

当前会话一键收藏

- `apps/daemon/test/session-favorite.test.ts`
- `apps/web-console/components/SessionFavorite.test.ts`
- `apps/web-console/lib/session-favorite.test.ts`

### session-recap

会话末尾回顾

- `apps/daemon/test/session-recap-settings.test.ts`
- `apps/daemon/test/session-recap-text.test.ts`
- `apps/daemon/test/session-recap-yield.test.ts`
- `apps/web-console/lib/session-recap.test.ts`

### session-recap-model-routing

会话回顾使用会话配置的模型

- `apps/daemon/test/session-recap-yield.test.ts`

### steer-completion-coverage

Bot 完成检查覆盖本次全部插话

- `packages/core/test/bot-completion-reliability.test.js`

### steer-model-flight

模型生成期间插话与旧工具启动前转向

- `packages/core/test/steer-tool-continuity.test.js`

## 目标、协作与外部软件

现状：`doc/prd/current/04-goals-and-collaboration.md`

点名来自：`doc/bot/05-goals-and-work.md`、`doc/bot/07-rooms.md`、`doc/bot/08-collaboration.md`

### bot-activity-flow

从 Bot 运行记录查看工作流

- `apps/web-console/lib/bot-activity-flow.test.ts`

### bot-autonomous-execution-coverage

Bot 自动选择并完整承接原有执行能力

- `packages/core/test/bot-autonomous-execution.test.js`
- `packages/core/test/bot-autonomous-lifecycle.test.js`

### bot-concurrent-subagents

Bot 并发工作时派生子代理，并允许子代理复用记忆与互助

- `packages/core/test/bot-concurrent-subagents.test.js`

### bot-create-named-tools

对话里能用 create_bot 和 create_room 创建

- `packages/core/test/product-admin-tools.test.js`

### bot-delegation-lookup

Bot 对话直接委派并打断重复查询

- `packages/agent-loop/src/turn/repeat-guard-kernel.test.ts`
- `packages/core/test/tool-exposure-tiers.test.js`

### bot-finish-follow-through

Bot 收尾时由运行时盯着做完

- `apps/daemon/test/bot-finish-settings.test.ts`
- `apps/web-console/lib/bot-finish.test.ts`
- `packages/agent-loop/src/recovery/advisory-grace.test.ts`
- `packages/agent-loop/src/turn/kernel.test.ts`
- `packages/core/test/bot-finish-follow-through.test.js`

### bot-flow-read-projection

工作流只接收展示所需的会话数据

- `apps/daemon/test/bot-flow-projection.test.ts`
- `apps/web-console/lib/bot-activity-flow.test.ts`

### bot-fork-retrievable-inheritance

Bot 子任务按权限检索父 Bot 的记忆、技能、文件与上下文

- `packages/core/test/bot-fork-retrieval.test.js`
- `packages/core/test/bot-fork-spawn-inheritance.test.js`
- `packages/core/test/fork-sibling-isolation.test.js`

### bot-goal-context-boundary

聊天隐藏内部摘要，历史 Goal 仅供回顾

- `apps/web-console/lib/session-panel-resource.test.ts`
- `packages/core/test/context-stack.test.js`
- `packages/core/test/conversation-clock-summary.test.js`

### bot-goal-result-return

子执行结果回到原目标并收口

- `packages/core/test/bot-goal-result-return.test.js`

### bot-multi-goal-coordination

Bot 多目标持续执行与自动选择执行方式

- `apps/daemon/test/bot-goals-http.test.ts`
- `apps/daemon/test/bot-goals.test.ts`
- `e2e/bot-goals-ui.spec.ts`
- `packages/core/test/bot-goal-intake.test.js`
- `packages/core/test/bot-goal-routing-gateway.test.js`
- `packages/core/test/bot-goal-routing-runtime.test.js`
- `packages/core/test/bot-goal-routing.test.js`
- `packages/core/test/bot-goal-runtime.test.js`
- `packages/core/test/bot-goals-budget.test.js`
- `packages/core/test/bot-goals-executor-cancellation.test.js`
- `packages/core/test/bot-goals-scheduler.test.js`
- `packages/core/test/bot-goals.test.js`

### bot-network-and-schedule-list

多 Bot 协作关系图与紧凑的定时列表

- `apps/web-console/components/routine-editor-dialog.test.ts`
- `apps/web-console/lib/network-observations.test.ts`

### bot-network-motion

协作网络从 Bot 特写展开

- `e2e/bot-notices-auth.spec.ts`

### bot-network-pan

横向拖动的 Bot 协作全景

- `e2e/bot-notices-auth.spec.ts`

### bot-product-admin

对话 bot 能管理产品和配置

- `packages/core/test/product-admin-tools.test.js`

### bot-product-p0

Bot可靠工作与可验收交付闭环

- `apps/web-console/lib/approval-preview.test.ts`
- `apps/web-console/lib/bot-dispatch.test.ts`
- `apps/web-console/lib/bot-product-state.test.ts`
- `apps/web-console/lib/bot-recovery-link.test.ts`
- `apps/web-console/lib/bot-work-state.test.ts`
- `e2e/bot-tasks-ui.spec.ts`
- `packages/core/test/bot-product-activity.test.js`
- `packages/core/test/bot-product-delivery.test.js`
- `packages/core/test/bot-work.test.js`

### bot-product-p1

Bot首次任务与软件连接引导

- `e2e/bot-first-task-onboarding.spec.ts`
- `e2e/bot-workspace-core.spec.ts`
- `packages/core/test/software-execution.test.js`
- `scripts/test/bot-product-connection.test.mjs`

### bot-product-p2

Bot成果复用记忆纠错与持续协作

- `e2e/bot-workspace-core.spec.ts`
- `packages/core/test/bot-product-collaboration.test.js`
- `packages/core/test/bot-product-delivery.test.js`
- `packages/core/test/bot-product-memory.test.js`
- `packages/core/test/bot-product-metrics.test.js`
- `packages/core/test/bot-product-routine.test.js`
- `scripts/test/bot-product-metrics.test.mjs`
- `scripts/test/bot-product-p2.test.mjs`

### bot-reliable-messaging

Bot可靠工作与身份连续性

- `packages/core/test/bot-work.test.js`
- `packages/core/test/message-agent.test.js`

### bot-room-console

大规模群的对话区界面

- `apps/web-console/components/play-group/room-console.test.ts`

### bot-room-goal-intake

群目标与中途插话

- `packages/core/test/bot-room-goal-intake.test.js`

### bot-room-inline-approval

群内原位批准

- `packages/core/test/bot-room-inline-approval.test.js`

### bot-room-recall

群纪要、群规约与按群取回

- `packages/core/test/bot-room-recall.test.js`
- `packages/core/test/message-agent.test.js`

### bot-room-sparse-routing

所有群稀疏唤醒

- `packages/core/test/bot-room-sparse-routing.test.js`
- `packages/core/test/bot-room-speaker-pick.test.js`
- `packages/core/test/bot-rooms.test.js`
- `packages/core/test/room-scheduling.test.js`

### bot-room-speaker-identity

Bot 一开始就知道群里发言用自己的身份

- `packages/core/test/bot-rooms.test.js`
- `packages/core/test/product-admin-tools.test.js`

### bot-room-speaker-pick

群聊按贴题程度决定谁开口

- `packages/core/test/bot-room-sparse-routing.test.js`
- `packages/core/test/bot-room-speaker-pick.test.js`
- `packages/core/test/bot-rooms.test.js`
- `packages/core/test/room-scheduling.test.js`
- `packages/core/test/room-speaker-score.test.js`

### bot-room-tasks

群子任务与成员接力

- `packages/core/test/bot-room-tasks.test.js`

### bot-room-touched-memory

按触达打通单聊记忆与群内容

- `packages/core/test/bot-room-touched-memory.test.js`

### bot-room-wave-dispatch

群发言并行与停止拦截

- `packages/core/test/bot-room-wave-dispatch.test.js`

### bot-rooms

多 Bot 群会话与可靠发言

- `apps/web-console/lib/history-window.test.ts`
- `e2e/bot-workspace-core.spec.ts`
- `packages/core/test/bot-room-sparse-routing.test.js`
- `packages/core/test/bot-room-speaker-pick.test.js`
- `packages/core/test/bot-room-wave-dispatch.test.js`
- `packages/core/test/bot-rooms.test.js`
- `packages/core/test/history-tool-unification.test.js`
- `packages/core/test/multimodal-runtime-context.test.ts`
- `packages/core/test/room-human-step.test.js`
- `packages/core/test/room-scheduling.test.js`
- `scripts/test/bot-room-routes.test.mjs`

### bot-software-execution

Bot 软件连接与可靠执行

- `e2e/bot-workspace-core.spec.ts`
- `packages/core/test/bash-execution-result.test.js`
- `packages/core/test/discovery-openapi.test.js`
- `packages/core/test/software-dns-policy.test.js`
- `packages/core/test/software-execution.test.js`
- `packages/core/test/software-http-response.test.js`
- `scripts/test/bot-software-credential-access.test.mjs`

### bot-task-permission-inheritance

同 Bot 任务继承权限，跨 Bot 按目标权限执行

- `packages/core/test/bot-concurrent-subagents.test.js`
- `packages/core/test/bot-policy.test.js`
- `packages/core/test/bot-product-collaboration.test.js`
- `packages/core/test/product-admin-tools.test.js`
- `packages/core/test/subagent-blocked.test.js`

### bot-task-terminal-wait

已结束的委派能唤醒接收回执的 Bot

- `packages/core/test/durable-wait-default.test.js`

### bots

Bot 名册、互发消息与权限

- `e2e/bot-policy-and-settings.spec.ts`
- `packages/core/test/bot-memory-namespace.test.js`
- `packages/core/test/bot-model-override.test.js`
- `packages/core/test/bots.test.js`
- `packages/core/test/legacy-bots-migration.test.js`
- `packages/core/test/message-agent-runtime.test.js`
- `packages/core/test/message-agent.test.js`
- `scripts/test/schema-migration-snapshots.test.mjs`
- `scripts/test/session-bot-policy-routes.test.mjs`

### default-super-bot

默认 Super Bot 的状态查看、派工与结果汇总

- `e2e/bot-tasks-ui.spec.ts`
- `e2e/bot-workspace-core.spec.ts`
- `e2e/lab.smoke.spec.ts`
- `packages/core/test/bot-work.test.js`
- `packages/core/test/message-agent.test.js`
- `scripts/test/bot-work-routes.test.mjs`

### goal-checkpoint-no-goal-once

未分配目标时进度保存只报一次

- `packages/agent-loop/src/turn/kernel.test.ts`
- `packages/core/test/goal-checkpoint-no-goal-once.test.js`

### group-chat-stable-layout

群聊顶部状态更新和输入区布局

- `apps/web-console/lib/e2e-migrated-contracts.test.ts`

### group-member-partial-roster

群里有旧成员时仍可添加当前可选的 Bot

- `apps/web-console/lib/bot-group.test.ts`

### group-mode-instant-selection

群聊回复方式可以连续切换

- `e2e/group-room-settings-ui.spec.ts`

### play-bot-group

Bot 会话列表里的多 Bot 群聊

- `apps/web-console/lib/bot-group.test.ts`

### room-budgets-default-off

群预算默认关闭，预算停下时写完的回复照常出现

- `apps/web-console/components/play-group/room-console.test.ts`
- `apps/web-console/lib/room-turn-notice.test.ts`
- `packages/core/test/bot-room-budget-default-off.test.js`

### room-debate-mode

群聊辩论回复方式

- `apps/web-console/lib/group-debate.test.ts`
- `e2e/group-room-settings-ui.spec.ts`
- `packages/core/test/bot-room-debate.test.js`

### room-task-collaboration

群聊临时负责人任务协作模式

- `e2e/room-settings-e2e.spec.ts`
- `packages/core/test/bot-room-wave-dispatch.test.js`
- `packages/core/test/bot-rooms.test.js`
- `packages/core/test/tool-exposure-tiers.test.js`

## 记忆、技能与定时任务

现状：`doc/prd/current/05-memory-skills-routines.md`

点名来自：`doc/bot/03-workspace.md`、`doc/bot/06-memory-skills-routines.md`

### bot-activity-open-session

活动卡点击打开所属会话

- `apps/web-console/components/BotActivityList.test.ts`
- `apps/web-console/lib/bot-activity.test.ts`
- `packages/core/test/bot-activity.test.js`

### bot-activity-rail

Lab activity rail 展示 Bot 在途工作，并按 owner 隔离

- `packages/core/test/bot-activity.test.js`

### bot-child-task-chat-entry

普通会话列表里的 Bot 子任务入口

- `apps/web-console/components/SessionListRow.child-task.test.ts`
- `apps/web-console/lib/bot-child-tasks.test.ts`
- `apps/web-console/lib/session-row.test.ts`

### bot-child-task-stream-entry

主对话流里的子任务入口

- `apps/web-console/components/BotChildTaskStreamEntry.test.ts`
- `apps/web-console/lib/bot-child-task-stream.test.ts`

### bot-console-selection

切换 Bot 时显示当前会话，开发态仍能载入默认 Bot

- `apps/web-console/lib/bot-console-selection.test.ts`

### bot-detail-child-tasks-tab

子任务改到详情页签

- `apps/web-console/components/BotDetailMenu.test.ts`

### bot-detail-menu

Bot 对话右侧详情菜单

- `apps/daemon/test/bot-materials.test.ts`
- `apps/web-console/components/BotDetailMenu.test.ts`
- `apps/web-console/lib/bot-detail-menu.test.ts`
- `e2e/bot-skills-daydream-ui.spec.ts`

### bot-detail-skill-management

在 Bot 详情中查看可选技能并管理技能

- `apps/daemon/test/bot-skill-selection.test.ts`
- `e2e/bot-skills-daydream-ui.spec.ts`
- `packages/core/test/agent-skill-management.test.js`

### bot-entry-simplification

Bot 创建入口统一与管理页面职责拆分

- `e2e/bot-creation-appearance.spec.ts`
- `e2e/bot-sidebar-groups.spec.ts`
- `e2e/bot-tasks-ui.spec.ts`

### bot-first-task-dismissal

首次任务引导可关闭且不干扰已有对话

- `e2e/bot-first-task-onboarding.spec.ts`

### bot-first-task-new-user

首次任务引导只给新用户看

- `e2e/bot-first-task-onboarding.spec.ts`

### bot-functional-groups

Bot 功能分组、共享范围优先级与头像修复

- `apps/web-console/components/BotFace.render.test.ts`
- `e2e/bot-sidebar-groups.spec.ts`
- `packages/core/test/bot-functional-groups.test.js`
- `packages/core/test/bot-reply-quote.test.js`
- `packages/core/test/bot-room-deletion.test.js`
- `packages/core/test/history-shared-isolation.test.js`
- `packages/core/test/memory-shared-context-isolation.test.js`
- `packages/core/test/session-fork.test.js`
- `scripts/test/bot-functional-group-routes.test.mjs`
- `scripts/test/route-access-contract.test.mjs`

### bot-gateway-delivery

IM 静默回复、至少一次投递与例行预检

- `apps/web-console/lib/cron.test.ts`
- `packages/capability-gateway/test/outbound-delivery.test.js`
- `packages/core/test/routine-precheck.test.js`
- `scripts/test/cron-job-patch.test.mjs`

### bot-goals-panel-rules

目标与进展只展示同时在做的多件事

- `apps/daemon/test/bot-goals-panel-rules.test.ts`
- `apps/web-console/components/bot-work/BotGoals.panel.test.ts`
- `packages/core/test/bot-goals-panel-rules.test.js`

### bot-goals-panel-threshold

目标与进展少于两个目标时不展示

- `e2e/bot-goals-ui.spec.ts`

### bot-group-cleanup

删除分组时可一并删除 Bot

- `e2e/bot-sidebar-groups.spec.ts`
- `scripts/test/bot-functional-group-routes.test.mjs`

### bot-group-disclosure-memory

刷新后记住各 Bot 分组的展开状态

- `e2e/bot-sidebar-groups.spec.ts`

### bot-group-drag-only

Bot 侧栏移组仅保留拖拽入口

- `e2e/bot-sidebar-groups.spec.ts`

### bot-history-memory

Bot 持续对话历史与记忆

- `apps/web-console/lib/history-window.test.ts`
- `e2e/bot-workspace-core.spec.ts`
- `packages/core/test/bot-history-memory.test.js`
- `packages/core/test/history-tool-unification.test.js`
- `packages/core/test/history-trigram-candidate.test.js`
- `packages/core/test/history-visible-fold.test.js`
- `scripts/test/bot-history-http.test.mjs`
- `scripts/test/bot-history-routes.test.mjs`

### bot-identity-continuity

Bot可靠工作与身份连续性

- `packages/core/test/bot-work.test.js`
- `packages/core/test/message-agent.test.js`
- `scripts/test/bot-identity-http.test.mjs`

### bot-panel-reset

切换 Bot 时重置记忆、暂停开关和软件连接

- `apps/web-console/lib/bot-panel-reset.test.ts`

### bot-pin-area

Bot 列表置顶区

- `apps/web-console/components/BotPinArea.test.ts`
- `apps/web-console/lib/bot-pin-area.test.ts`
- `apps/web-console/lib/bot-pin.test.ts`
- `e2e/bot-sidebar-groups.spec.ts`

### bot-product-p2

Bot成果复用记忆纠错与持续协作

- `e2e/bot-workspace-core.spec.ts`
- `packages/core/test/bot-product-collaboration.test.js`
- `packages/core/test/bot-product-delivery.test.js`
- `packages/core/test/bot-product-memory.test.js`
- `packages/core/test/bot-product-metrics.test.js`
- `packages/core/test/bot-product-routine.test.js`
- `scripts/test/bot-product-metrics.test.mjs`
- `scripts/test/bot-product-p2.test.mjs`

### bot-routine-create-receipt

Bot 对话直接创建定时任务并取得确认

- `packages/core/test/bot-history-memory.test.js`
- `packages/core/test/routine-lifecycle.test.js`

### bot-routine-lifecycle

Bot 可靠例行任务

- `apps/web-console/lib/routine-status.test.ts`
- `apps/web-console/lib/routine-time.test.ts`
- `e2e/bot-tasks-ui.spec.ts`
- `e2e/bot-workspace-core.spec.ts`
- `packages/core/test/cron-facade.test.js`
- `packages/core/test/cron-store.test.js`
- `packages/core/test/event-routine.test.js`
- `packages/core/test/routine-continuation.test.js`
- `packages/core/test/routine-lease.test.js`
- `packages/core/test/routine-lifecycle.test.js`
- `packages/core/test/routine-room-delivery.test.js`
- `scripts/test/cron-job-patch.test.mjs`

### bot-routine-main-session

Bot 定时任务跟自己的会话走

- `e2e/bot-workspace-core.spec.ts`
- `packages/core/test/routine-bot-session.test.js`

### bot-scoped-skill-sharing

Bot 私有技能沉淀与指定 Bot 共享

- `e2e/bot-skills-daydream-ui.spec.ts`
- `packages/core/test/bot-scoped-skills.test.js`

### bot-sidebar-routing

Bot 名册入口与主对话一致

- `apps/web-console/lib/bots.test.ts`
- `e2e/bot-sidebar-groups.spec.ts`
- `e2e/chat-history-sidebar.spec.ts`

### bot-skill-panel-layout

Bot 技能面板布局清晰且适应窄屏

- `e2e/bot-skills-daydream-ui.spec.ts`

### bot-switch-live-turn

切换 Bot 后主画面离开上一场进行中的对话

- `apps/web-console/lib/live-turn-session.test.ts`
- `apps/web-console/lib/session-panel-resource.test.ts`
- `e2e/bot-switch-live-turn.spec.ts`

### bot-turn-ownership

Bot 当轮任务和目标审查归属

- `packages/core/test/bot-goal-only-when-needed.test.js`
- `packages/core/test/context-stack.test.js`
- `scripts/test/bot-turn-ownership.test.mjs`

### bot-workspace-interaction-polish

Bot 工作台引用、任务通知、上下文与长会话体验优化

- `apps/web-console/lib/feed-window.test.ts`
- `apps/web-console/lib/reply-end-actions.test.ts`
- `e2e/bot-draft-and-chat-ux.spec.ts`
- `packages/core/test/bot-functional-groups.test.js`
- `packages/core/test/normal-request-budget.test.js`
- `packages/core/test/routine-continuation.test.js`

### bots

Bot 名册、互发消息与权限

- `e2e/bot-policy-and-settings.spec.ts`
- `packages/core/test/bot-memory-namespace.test.js`
- `packages/core/test/bot-model-override.test.js`
- `packages/core/test/bots.test.js`
- `packages/core/test/legacy-bots-migration.test.js`
- `packages/core/test/message-agent-runtime.test.js`
- `packages/core/test/message-agent.test.js`
- `scripts/test/schema-migration-snapshots.test.mjs`
- `scripts/test/session-bot-policy-routes.test.mjs`

### daydream-unlimited-resume

每日复盘移除额度并续跑

- `packages/core/test/bot-daydream-local.test.js`

### functional-group-disclosure

Bot 侧栏功能分组折叠与展开

- `e2e/bot-sidebar-groups.spec.ts`

### lean-default-skills

精简默认技能并保留按需发现

- `packages/core/test/lean-default-skills.test.js`

### low-interference-onboarding-goals

仅向新用户展示首次引导并隐藏少量目标面板

- `e2e/bot-first-task-onboarding.spec.ts`
- `e2e/bot-goals-ui.spec.ts`

### memory-read-source-unavailable

读不到的记忆来源一轮只说明一次

- `packages/agent-loop/src/runtime/tool-loop.test.ts`
- `packages/core/test/memory-read-source-unavailable.test.js`
- `packages/core/test/source-unavailable-turn-stop.test.js`

### skill-load-recovery

自建技能与搜索结果可加载

- `packages/core/test/skill-load-recovery.test.js`

### turn-stats-end-time

对话轮次统计显示结束时间

- `apps/web-console/lib/turn-feed-stats.test.ts`

## 安全、模型与运行方式

现状：`doc/prd/current/06-safety-and-runtime.md`

点名来自：`doc/bot/02-identity.md`、`doc/bot/05-goals-and-work.md`、`doc/bot/09-safety.md`

### bot-activity-flow

从 Bot 运行记录查看工作流

- `apps/web-console/lib/bot-activity-flow.test.ts`

### bot-autonomous-execution-coverage

Bot 自动选择并完整承接原有执行能力

- `packages/core/test/bot-autonomous-execution.test.js`
- `packages/core/test/bot-autonomous-lifecycle.test.js`

### bot-chat-header

Bot 对话头部只显示名字、活脸和权限入口

- `apps/web-console/lib/bot-chat-header.test.ts`

### bot-coaching-loop

Bot 行为契约与有证据的经验沉淀

- `apps/daemon/test/bot-coaching.test.ts`
- `packages/core/test/bot-coaching.test.js`
- `packages/core/test/product-admin-tools.test.js`

### bot-coaching-playbook

项目内置 Bot 调教流程

- `packages/core/test/bot-coaching-playbook.test.js`

### bot-concurrent-subagents

Bot 并发工作时派生子代理，并允许子代理复用记忆与互助

- `packages/core/test/bot-concurrent-subagents.test.js`

### bot-create-named-tools

对话里能用 create_bot 和 create_room 创建

- `packages/core/test/product-admin-tools.test.js`

### bot-delegation-lookup

Bot 对话直接委派并打断重复查询

- `packages/agent-loop/src/turn/repeat-guard-kernel.test.ts`
- `packages/core/test/tool-exposure-tiers.test.js`

### bot-face-readable-shapes

脸型圆润，列表里能看见表情，干活时更忙

- `apps/web-console/components/BotFace.render.test.ts`
- `apps/web-console/lib/bot-face.test.ts`

### bot-finish-follow-through

Bot 收尾时由运行时盯着做完

- `apps/daemon/test/bot-finish-settings.test.ts`
- `apps/web-console/lib/bot-finish.test.ts`
- `packages/agent-loop/src/recovery/advisory-grace.test.ts`
- `packages/agent-loop/src/turn/kernel.test.ts`
- `packages/core/test/bot-finish-follow-through.test.js`

### bot-flow-read-projection

工作流只接收展示所需的会话数据

- `apps/daemon/test/bot-flow-projection.test.ts`
- `apps/web-console/lib/bot-activity-flow.test.ts`

### bot-fork-retrievable-inheritance

Bot 子任务按权限检索父 Bot 的记忆、技能、文件与上下文

- `packages/core/test/bot-fork-retrieval.test.js`
- `packages/core/test/bot-fork-spawn-inheritance.test.js`
- `packages/core/test/fork-sibling-isolation.test.js`

### bot-goal-context-boundary

聊天隐藏内部摘要，历史 Goal 仅供回顾

- `apps/web-console/lib/session-panel-resource.test.ts`
- `packages/core/test/context-stack.test.js`
- `packages/core/test/conversation-clock-summary.test.js`

### bot-goal-result-return

子执行结果回到原目标并收口

- `packages/core/test/bot-goal-result-return.test.js`

### bot-mock-interview

内置模拟面试官按指定信息出题、评分并给改进建议

- `packages/core/test/bot-mock-interview.test.js`

### bot-multi-goal-coordination

Bot 多目标持续执行与自动选择执行方式

- `apps/daemon/test/bot-goals-http.test.ts`
- `apps/daemon/test/bot-goals.test.ts`
- `e2e/bot-goals-ui.spec.ts`
- `packages/core/test/bot-goal-intake.test.js`
- `packages/core/test/bot-goal-routing-gateway.test.js`
- `packages/core/test/bot-goal-routing-runtime.test.js`
- `packages/core/test/bot-goal-routing.test.js`
- `packages/core/test/bot-goal-runtime.test.js`
- `packages/core/test/bot-goals-budget.test.js`
- `packages/core/test/bot-goals-executor-cancellation.test.js`
- `packages/core/test/bot-goals-scheduler.test.js`
- `packages/core/test/bot-goals.test.js`

### bot-network-and-schedule-list

多 Bot 协作关系图与紧凑的定时列表

- `apps/web-console/components/routine-editor-dialog.test.ts`
- `apps/web-console/lib/network-observations.test.ts`

### bot-network-motion

协作网络从 Bot 特写展开

- `e2e/bot-notices-auth.spec.ts`

### bot-network-pan

横向拖动的 Bot 协作全景

- `e2e/bot-notices-auth.spec.ts`

### bot-product-p0

Bot可靠工作与可验收交付闭环

- `apps/web-console/lib/approval-preview.test.ts`
- `apps/web-console/lib/bot-dispatch.test.ts`
- `apps/web-console/lib/bot-product-state.test.ts`
- `apps/web-console/lib/bot-recovery-link.test.ts`
- `apps/web-console/lib/bot-work-state.test.ts`
- `e2e/bot-tasks-ui.spec.ts`
- `packages/core/test/bot-product-activity.test.js`
- `packages/core/test/bot-product-delivery.test.js`
- `packages/core/test/bot-work.test.js`

### bot-product-p1

Bot首次任务与软件连接引导

- `e2e/bot-first-task-onboarding.spec.ts`
- `e2e/bot-workspace-core.spec.ts`
- `packages/core/test/software-execution.test.js`
- `scripts/test/bot-product-connection.test.mjs`

### bot-product-p2

Bot成果复用记忆纠错与持续协作

- `e2e/bot-workspace-core.spec.ts`
- `packages/core/test/bot-product-collaboration.test.js`
- `packages/core/test/bot-product-delivery.test.js`
- `packages/core/test/bot-product-memory.test.js`
- `packages/core/test/bot-product-metrics.test.js`
- `packages/core/test/bot-product-routine.test.js`
- `scripts/test/bot-product-metrics.test.mjs`
- `scripts/test/bot-product-p2.test.mjs`

### bot-robot-faces

Bot 显示稳定的机器人头像

- `apps/web-console/lib/bot-face.test.ts`

### bot-session-row

单 Bot 会话行显示名字、问题和活体脸

- `apps/web-console/lib/e2e-migrated-contracts.test.ts`
- `apps/web-console/lib/session-row.test.ts`
- `packages/core/test/bot-history-memory.test.js`

### bot-task-permission-inheritance

同 Bot 任务继承权限，跨 Bot 按目标权限执行

- `packages/core/test/bot-concurrent-subagents.test.js`
- `packages/core/test/bot-policy.test.js`
- `packages/core/test/bot-product-collaboration.test.js`
- `packages/core/test/product-admin-tools.test.js`
- `packages/core/test/subagent-blocked.test.js`

### bot-task-terminal-wait

已结束的委派能唤醒接收回执的 Bot

- `packages/core/test/durable-wait-default.test.js`

### bots

Bot 名册、互发消息与权限

- `e2e/bot-policy-and-settings.spec.ts`
- `packages/core/test/bot-memory-namespace.test.js`
- `packages/core/test/bot-model-override.test.js`
- `packages/core/test/bots.test.js`
- `packages/core/test/legacy-bots-migration.test.js`
- `packages/core/test/message-agent-runtime.test.js`
- `packages/core/test/message-agent.test.js`
- `scripts/test/schema-migration-snapshots.test.mjs`
- `scripts/test/session-bot-policy-routes.test.mjs`

### default-super-bot

默认 Super Bot 的状态查看、派工与结果汇总

- `e2e/bot-tasks-ui.spec.ts`
- `e2e/bot-workspace-core.spec.ts`
- `e2e/lab.smoke.spec.ts`
- `packages/core/test/bot-work.test.js`
- `packages/core/test/message-agent.test.js`
- `scripts/test/bot-work-routes.test.mjs`

### goal-checkpoint-no-goal-once

未分配目标时进度保存只报一次

- `packages/agent-loop/src/turn/kernel.test.ts`
- `packages/core/test/goal-checkpoint-no-goal-once.test.js`

### literal-tool-identifiers

保留完整查询标识符并以成功读取作为保存依据

- `packages/core/test/prompt-variant-settings.test.js`
- `scripts/test/session-failure-audit.test.mjs`

### loop-guard-model-switch

重复检测默认只约束弱模型

- `apps/web-console/lib/i18n/repeat-guard-copy.test.ts`
- `packages/agent-loop/src/assembly/max-host.test.ts`
- `packages/agent-loop/src/recovery/repeat-guard.test.ts`
- `packages/agent-loop/src/tools/shell-policy.test.ts`
- `packages/agent-loop/src/turn/repeat-guard-kernel.test.ts`
- `packages/core/test/repeat-guard-settings.test.js`

### night-runtime-reliability

夜间运行可靠性修复

- `apps/web-console/lib/live-stream-once.test.ts`
- `apps/web-console/lib/stream-segments.test.ts`
- `e2e/chat-basics.spec.ts`
- `packages/agent-loop/src/turn/repeat-guard-kernel.test.ts`
- `packages/core/test/skill-manifest-gate.test.js`
- `scripts/workflows/material-source-isolation.test.mjs`

### skill-load-visible

对话流直接显示加载的技能名称

- `apps/web-console/components/correction-capture.test.ts`
- `apps/web-console/lib/session-brief.test.ts`
- `apps/web-console/lib/skill-load-label.test.ts`

### tool-search-experiment

可切换的增强工具检索实验

- `e2e/settings-tools.spec.ts`
- `packages/core/test/tool-search-experiment.test.js`
- `scripts/test/settings-route-contracts.test.mjs`

### unattended-approval-expiry

无人值守审批超时拒绝

- `apps/web-console/lib/approval-inbox.test.ts`
- `packages/core/test/unattended-approval-expiry.test.js`
- `packages/core/test/unattended-approval-writer-scope.test.js`

### unowned-legacy-bot

无主旧 Bot 不被打开时认领

- `packages/core/test/message-agent.test.js`
- `packages/core/test/unowned-legacy-bot.test.js`

## 自愈、演进与平台能力

现状：`doc/prd/current/07-evolution-and-platform.md`

点名来自：`doc/bot/05-goals-and-work.md`

### bot-activity-flow

从 Bot 运行记录查看工作流

- `apps/web-console/lib/bot-activity-flow.test.ts`

### bot-autonomous-execution-coverage

Bot 自动选择并完整承接原有执行能力

- `packages/core/test/bot-autonomous-execution.test.js`
- `packages/core/test/bot-autonomous-lifecycle.test.js`

### bot-concurrent-subagents

Bot 并发工作时派生子代理，并允许子代理复用记忆与互助

- `packages/core/test/bot-concurrent-subagents.test.js`

### bot-delegation-lookup

Bot 对话直接委派并打断重复查询

- `packages/agent-loop/src/turn/repeat-guard-kernel.test.ts`
- `packages/core/test/tool-exposure-tiers.test.js`

### bot-finish-follow-through

Bot 收尾时由运行时盯着做完

- `apps/daemon/test/bot-finish-settings.test.ts`
- `apps/web-console/lib/bot-finish.test.ts`
- `packages/agent-loop/src/recovery/advisory-grace.test.ts`
- `packages/agent-loop/src/turn/kernel.test.ts`
- `packages/core/test/bot-finish-follow-through.test.js`

### bot-flow-read-projection

工作流只接收展示所需的会话数据

- `apps/daemon/test/bot-flow-projection.test.ts`
- `apps/web-console/lib/bot-activity-flow.test.ts`

### bot-fork-retrievable-inheritance

Bot 子任务按权限检索父 Bot 的记忆、技能、文件与上下文

- `packages/core/test/bot-fork-retrieval.test.js`
- `packages/core/test/bot-fork-spawn-inheritance.test.js`
- `packages/core/test/fork-sibling-isolation.test.js`

### bot-goal-context-boundary

聊天隐藏内部摘要，历史 Goal 仅供回顾

- `apps/web-console/lib/session-panel-resource.test.ts`
- `packages/core/test/context-stack.test.js`
- `packages/core/test/conversation-clock-summary.test.js`

### bot-goal-result-return

子执行结果回到原目标并收口

- `packages/core/test/bot-goal-result-return.test.js`

### bot-multi-goal-coordination

Bot 多目标持续执行与自动选择执行方式

- `apps/daemon/test/bot-goals-http.test.ts`
- `apps/daemon/test/bot-goals.test.ts`
- `e2e/bot-goals-ui.spec.ts`
- `packages/core/test/bot-goal-intake.test.js`
- `packages/core/test/bot-goal-routing-gateway.test.js`
- `packages/core/test/bot-goal-routing-runtime.test.js`
- `packages/core/test/bot-goal-routing.test.js`
- `packages/core/test/bot-goal-runtime.test.js`
- `packages/core/test/bot-goals-budget.test.js`
- `packages/core/test/bot-goals-executor-cancellation.test.js`
- `packages/core/test/bot-goals-scheduler.test.js`
- `packages/core/test/bot-goals.test.js`

### bot-network-and-schedule-list

多 Bot 协作关系图与紧凑的定时列表

- `apps/web-console/components/routine-editor-dialog.test.ts`
- `apps/web-console/lib/network-observations.test.ts`

### bot-network-motion

协作网络从 Bot 特写展开

- `e2e/bot-notices-auth.spec.ts`

### bot-network-pan

横向拖动的 Bot 协作全景

- `e2e/bot-notices-auth.spec.ts`

### bot-product-p0

Bot可靠工作与可验收交付闭环

- `apps/web-console/lib/approval-preview.test.ts`
- `apps/web-console/lib/bot-dispatch.test.ts`
- `apps/web-console/lib/bot-product-state.test.ts`
- `apps/web-console/lib/bot-recovery-link.test.ts`
- `apps/web-console/lib/bot-work-state.test.ts`
- `e2e/bot-tasks-ui.spec.ts`
- `packages/core/test/bot-product-activity.test.js`
- `packages/core/test/bot-product-delivery.test.js`
- `packages/core/test/bot-work.test.js`

### bot-product-p1

Bot首次任务与软件连接引导

- `e2e/bot-first-task-onboarding.spec.ts`
- `e2e/bot-workspace-core.spec.ts`
- `packages/core/test/software-execution.test.js`
- `scripts/test/bot-product-connection.test.mjs`

### bot-product-p2

Bot成果复用记忆纠错与持续协作

- `e2e/bot-workspace-core.spec.ts`
- `packages/core/test/bot-product-collaboration.test.js`
- `packages/core/test/bot-product-delivery.test.js`
- `packages/core/test/bot-product-memory.test.js`
- `packages/core/test/bot-product-metrics.test.js`
- `packages/core/test/bot-product-routine.test.js`
- `scripts/test/bot-product-metrics.test.mjs`
- `scripts/test/bot-product-p2.test.mjs`

### bot-task-permission-inheritance

同 Bot 任务继承权限，跨 Bot 按目标权限执行

- `packages/core/test/bot-concurrent-subagents.test.js`
- `packages/core/test/bot-policy.test.js`
- `packages/core/test/bot-product-collaboration.test.js`
- `packages/core/test/product-admin-tools.test.js`
- `packages/core/test/subagent-blocked.test.js`

### bot-task-terminal-wait

已结束的委派能唤醒接收回执的 Bot

- `packages/core/test/durable-wait-default.test.js`

### goal-checkpoint-no-goal-once

未分配目标时进度保存只报一次

- `packages/agent-loop/src/turn/kernel.test.ts`
- `packages/core/test/goal-checkpoint-no-goal-once.test.js`

## 没有被现状章节点名的已实现规格

### a2ui-drafts-snapshots-charts

A2UI 表单草稿防丢、活跃卡片快照投影与轻量原生图表表格

- `apps/daemon/test/a2ui-action-draft.test.ts`
- `apps/web-console/components/a2ui/components/table-chart.test.ts`
- `apps/web-console/lib/a2ui-action-display.test.ts`
- `packages/core/test/a2ui-surface-projection.test.js`

### acceptance-gate

验收标准门禁（需求 → 可执行验收用例）

- `scripts/test/acceptance-gate-cli.test.mjs`
- `scripts/test/acceptance-lib.test.mjs`

### agent-as-folder-eval

Agent-as-folder path + eval default-on

- `packages/core/test/agent-as-folder-eval.test.js`

### agent-feature-map

从用户说法查找功能实现和验证入口

- `scripts/prd/feature-map.test.mjs`

### agent-learning-governance

纠错评测、技能验证、输入授权与事件调度

- `apps/daemon/test/learning-http.test.ts`
- `e2e/reliability-governance.spec.ts`
- `packages/core/test/learning-governance.test.js`

### agent-loop-overflow-resilience

长对话上下文溢出后能恢复且不丢记忆附录

- `packages/agent-loop/src/model/responses-terminal.test.ts`
- `packages/agent-loop/src/turn/kernel.test.ts`
- `packages/agent-loop/src/turn/prepare-input-cache.test.ts`

### agent-skill-management

Agent 在对话中管理自身技能

- `e2e/bot-skills-daydream-ui.spec.ts`
- `packages/core/test/agent-skill-management.test.js`

### agents-clean-layout

Bot 管理页清爽布局

- `e2e/agents-management.spec.ts`

### agents-management

Bots / Agents / Teams / Skills 管理页清晰易用

- `apps/web-console/lib/agents-view.test.ts`
- `e2e/agents-management.spec.ts`
- `e2e/bot-policy-and-settings.spec.ts`

### always-on-reliability

常驻 Agent 的恢复、通知、长期评测、缓存诊断与压缩契约

- `apps/daemon/test/session-reliability.test.ts`
- `e2e/reliability-governance.spec.ts`
- `packages/core/test/always-on-reliability.test.js`

### app-frosted-glass

整个应用是毛玻璃

- `apps/desktop/src/window-glass.test.ts`
- `apps/web-console/components/sections/settings/settings-glass.test.ts`
- `apps/web-console/styles/glass.test.ts`

### approval-explanations

审批操作与风险说明

- `apps/daemon/test/approval-explanation.test.ts`
- `apps/web-console/components/approval-explanation.test.ts`

### approval-sandbox-matrix

Shell 审批对齐与分组审批矩阵

- `packages/core/test/approval-sandbox-matrix.test.js`

### ask-user-live-stream

回答追问后继续看到生成内容

- `apps/web-console/lib/live-stream-attach.test.ts`
- `packages/core/test/ask-user-live-stream.test.js`

### assistant-actions-at-end

助手消息的引用/纠错按钮放在正文末尾

- `apps/web-console/components/assistant-actions-at-end.test.ts`

### assistant-label-dedupe

连续助手发言只在第一条显示「助手」标题

- `apps/web-console/components/correction-capture.test.ts`
- `apps/web-console/lib/assistant-label-run.test.ts`

### assistant-repeat-collapse

助手正文里相邻的重复行收成一行

- `apps/web-console/lib/collapse-repeated-lines.test.ts`

### assistant-run-spacing

连续助手消息省略标题后不留大段空白

- `apps/web-console/components/assistant-run-spacing.test.ts`

### auto-review-authorized-by

Auto-review 批准回执记录授权引用

- `packages/agent-loop/src/approval/auto-review.test.ts`
- `packages/core/test/approval-authorized-by.test.js`

### auto-review-shell-mcp

Auto-review 工具级审批卡（高危 Shell/MCP）

- `apps/web-console/components/AutoReviewMarks.render.test.ts`
- `apps/web-console/lib/auto-review-card.test.ts`
- `packages/agent-loop/src/approval/auto-review.test.ts`
- `packages/core/test/model-sandbox-isolation.test.js`

### auto-source-continuity

Auto 对话连续执行

- `packages/core/test/local-source-unlock.test.js`

### background-job-notice

后台任务回执保留系统身份

- `apps/web-console/lib/system-message-kind.test.ts`
- `e2e/transcript-cards-ui.spec.ts`
- `packages/core/test/bot-autonomous-lifecycle.test.js`

### background-job-restart

重启后中断无人执行的后台命令

- `packages/core/test/background-job-restart.test.js`

### bg-run-host-park

Host parks durable wait for owned bg_run

- `packages/core/test/bg-run-host-park.test.js`

### bombadil-bot-stability

Bot 切换稳定性探索

- `scripts/bombadil/bot-switch.test.mjs`

### bot-async-summary

Bot 历史摘要后台更新

- `packages/core/test/bot-async-summary.test.js`

### bot-bloub-dynamic

Bloub 动态头像风格

- `apps/web-console/lib/bloub-motion.test.ts`
- `apps/web-console/lib/bot-face-save.test.ts`
- `e2e/bot-creation-appearance.spec.ts`
- `packages/core/test/bots.test.js`

### bot-child-task-chip-fill

子任务芯片有底色

- `apps/web-console/components/BotChildTaskStreamEntry.test.ts`

### bot-coding-agent-tools

Bot 识别并善用本机编程助手处理深度编码任务

- `apps/daemon/test/external-ai-settings.test.ts`
- `apps/web-console/components/ExternalAiSettingsCard.test.ts`
- `packages/core/test/bot-coding-agent-tools.test.js`

### bot-commander-task-stack

Bot 主从任务栈与短编号调控

- `apps/daemon/test/bot-stack-and-default-skills-http.test.ts`
- `apps/web-console/lib/bot-goals.test.ts`
- `packages/core/test/bot-commander-task-stack.test.js`
- `packages/core/test/bot-concurrent-subagents.test.js`

### bot-completion-reliability

完成验证可追溯与任务收尾可靠性

- `packages/core/test/bot-completion-reliability.test.js`
- `scripts/test/bot-quality-reliability.test.mjs`
- `scripts/test/completion-audit.test.mjs`

### bot-concise-replies

Bot 回复默认直说结果

- `packages/core/test/product-admin-tools.test.js`

### bot-context-graph

Bot 模式全链路 Context Graph 接入与可视化配置

- `apps/daemon/test/context-graph-http.test.ts`
- `apps/web-console/lib/context-graph.test.ts`
- `packages/core/test/bot-context-graph-client.test.ts`
- `packages/core/test/bot-context-graph-fork-room.test.ts`
- `packages/core/test/bot-context-graph-runtime.test.ts`

### bot-daydream-http

每日复盘与共享治理真实 HTTP 通路

- `apps/daemon/test/bot-daydream-http.test.ts`

### bot-daydream-integration

每日复盘共享成果进入后续 Bot 任务

- `packages/core/test/daydream-integration.test.js`
- `packages/core/test/daydream-runtime.test.js`

### bot-daydream-knowledge

Daydream Super Bot 共享治理

- `packages/core/test/daydream-knowledge.test.js`

### bot-daydream-local

Bot 每日独立复盘

- `packages/core/test/bot-daydream-local.test.js`

### bot-daydream-missing-session

缺少固定对话时每日复盘继续

- `packages/core/test/daydream-runtime.test.js`

### bot-daydream-ui

Bot 每日复盘配置与治理界面

- `e2e/bot-skills-daydream-ui.spec.ts`

### bot-default-skills

Bot 默认加载技能与仅手动触发技能兼容

- `apps/daemon/test/bot-stack-and-default-skills-http.test.ts`
- `apps/web-console/components/BotDetailSkillPreloadControl.test.ts`
- `packages/core/test/bot-default-skills.test.js`

### bot-delete

删除 Bot 并保留对话历史

- `apps/daemon/test/bot-delete.test.ts`
- `e2e/bot-sidebar-groups.spec.ts`

### bot-dialog-solid

Bot 消息弹窗使用纯色背景

- `apps/web-console/lib/e2e-migrated-contracts.test.ts`

### bot-entry-dialog-shell

新建 Bot 弹窗遮罩与底部按钮

- `apps/web-console/components/BotEntryDialog.test.ts`
- `e2e/bot-sidebar-groups.spec.ts`

### bot-execution-p0

Bot 任务直达执行与证据保真

- `packages/core/test/bot-execution-p0.test.js`
- `packages/core/test/bot-goal-result-return.test.js`

### bot-extreme-concurrency

Bot 以高并发同时推进多件工作

- `apps/web-console/lib/bot-goal-concurrency.test.ts`
- `packages/core/test/bot-extreme-concurrency.test.js`

### bot-face-soft-style

软萌机器人脸与经典脸并存

- `apps/web-console/components/BotFace.render.test.ts`
- `apps/web-console/lib/bot-avatar.test.ts`
- `apps/web-console/lib/bot-face-save.test.ts`
- `apps/web-console/lib/bot-face.test.ts`
- `apps/web-console/lib/soft-bot-face.test.ts`
- `packages/core/test/bots.test.js`

### bot-follow-default

Bot 跟随默认模型

- `apps/web-console/lib/bot-model.test.ts`
- `packages/core/test/bot-model-override.test.js`

### bot-fork-sessions-in-detail

Bot 子任务会话放进详情菜单

- `apps/web-console/components/BotDetailMenu.test.ts`
- `apps/web-console/lib/bot-child-tasks.test.ts`

### bot-goal-conclusion

目标结算与子会话身份的生命周期闭环

- `packages/core/test/bot-goal-conclusion.test.js`
- `packages/core/test/bot-goals-scheduler.test.js`
- `packages/core/test/bot-goals.test.js`

### bot-goal-lifecycle-boundaries

Bot 目标跨用户与执行生命周期闭环

- `apps/daemon/test/bot-goals-http.test.ts`
- `apps/daemon/test/bot-goals.test.ts`
- `apps/web-console/components/bot-work/BotGoals.panel.test.ts`
- `e2e/bot-goals-ui.spec.ts`
- `packages/core/test/bot-goal-boundaries.test.js`

### bot-goal-live-chain

Bot 默认配置完整执行与证据回流

- `packages/core/test/bot-goal-live-chain.test.js`
- `packages/core/test/bot-goal-routing-runtime.test.js`
- `packages/core/test/deferred-tool-load.test.js`

### bot-goal-live-strip-cleanup

合并重复目标条至单一「目标与进展」面板、精简交互并收紧只读误建目标

- `apps/web-console/components/bot-work/BotGoals.unified.test.ts`
- `apps/web-console/lib/debug-display.test.ts`
- `packages/core/test/bot-goal-scheduler-intake-guard.test.js`

### bot-goal-nested-approval

目标子任务的待批准出现在主对话

- `apps/web-console/lib/goal-chat-approvals.test.ts`
- `packages/core/test/bot-goals-scheduler.test.js`

### bot-goal-only-when-needed

Bot 只在必须时才为目标再开子任务

- `packages/core/test/bot-goal-only-when-needed.test.js`

### bot-goal-review-continuation-guard

Bot 目标轮内续跑防复读、跨话题隔离与只读检索免挂后台任务

- `packages/core/test/bot-goal-review-continuation-guard.test.js`
- `packages/core/test/bot-goal-scheduler-intake-guard.test.js`

### bot-goals-panel-layout

目标与进展面板布局与表单控件对齐

- `apps/web-console/components/bot-work/bot-goals.layout.test.ts`

### bot-group-click-no-list-refresh

点击 Bot 菜单群聊不刷新左侧列表

- `apps/web-console/components/sidechat/SidechatWorkspace.test.ts`

### bot-infinite-stream

Bot 无限流对话：多轮压缩后无缝续聊

- `packages/core/test/bot-infinite-stream.test.js`

### bot-linked-watchers

关联原工作的临时盯梢与观察证据

- `e2e/bot-workspace-core.spec.ts`
- `packages/core/test/bot-goals-scheduler.test.js`
- `packages/core/test/bot-linked-watchers-runtime.test.js`
- `packages/core/test/bot-linked-watchers.test.js`
- `scripts/test/bot-linked-watchers-http.test.mjs`

### bot-list-face-plate

侧栏 Bot 脸保持原形，不套外框也不拉变形

- `apps/web-console/components/SessionListRow.face-plate.test.ts`

### bot-list-idle-motion

Bot 列表待机头像保持活性

- `apps/web-console/lib/bot-face.test.ts`
- `apps/web-console/lib/e2e-migrated-contracts.test.ts`

### bot-memory-continuity-isolation

Bot 记忆连续性与子代理隔离

- `packages/core/test/bot-memory-continuity-isolation.test.js`

### bot-message-name

Bot 回复标签显示 Bot 名称

- `apps/web-console/lib/assistant-name.test.ts`

### bot-multiimage-flow-fixes

Bot 模式多图对话流端到端修复（群聊、目标派发、并发隔离、压缩清理与引用）

- `packages/agent-loop/src/turn/prepare-input-cache.test.ts`
- `packages/agent-loop/src/turn/prepare-turn-input.test.ts`
- `packages/agent-loop/src/turn/prepare-view.test.ts`
- `packages/core/test/bot-fork-image-isolation.test.js`
- `packages/core/test/bot-goal-fork-images.test.js`
- `packages/core/test/bot-image-retention-lifecycle.test.js`
- `packages/core/test/bot-image-view-cache-quote.test.js`
- `packages/core/test/bot-room-multiimage.test.js`

### bot-pin-permission

Bot 模型与思考力度固定的修改权限

- `apps/daemon/test/bot-pin-permission-http.test.ts`
- `apps/web-console/lib/bot-pin-error.test.ts`
- `packages/core/test/bot-pin-permission.test.js`

### bot-pin-sync

跨浏览器置顶同步

- `apps/daemon/test/bot-pin-settings-http.test.ts`
- `apps/web-console/lib/bot-pin-sync.test.ts`

### bot-quality-reliability

限定写入范围与辅助判断可靠性及重复对照

- `packages/core/test/bot-quality-reliability.test.js`
- `scripts/test/bot-quality-reliability.test.mjs`

### bot-quality-sample-plan

真实模型评估的独立任务与样本量预检

- `scripts/test/quality-sample-plan.test.mjs`

### bot-readonly-api

Bot 正文 API 与显式只读路由

- `apps/daemon/test/bot-readonly-api-http.test.ts`
- `packages/core/test/bot-readonly-api.test.js`

### bot-recall-replies

Bot 原文召回与逐字确认

- `packages/core/test/bot-recall-replies.test.js`

### bot-receipt-queue

历史回执不占用新委派的执行位置

- `packages/core/test/bot-work.test.js`
- `scripts/test/bot-http-soak-math.test.mjs`

### bot-relay-island

Bot 通信收起为灵动岛式胶囊

- `apps/web-console/components/bot-relay-strip.test.ts`
- `apps/web-console/lib/e2e-migrated-contracts.test.ts`

### bot-relay-slug

非 bot_ 前缀的 Bot 通信也收成小提醒

- `apps/web-console/lib/bot-relay-message.test.ts`

### bot-relay-strip

Bot 间通信在聊天流里显示为紧凑通信条，点击弹窗看全文

- `apps/web-console/components/bot-relay-strip.test.ts`
- `apps/web-console/lib/bot-relay-message.test.ts`

### bot-room-work-continuity

群派工到原 Bot 持久工作的可靠承接

- `e2e/bot-workspace-core.spec.ts`
- `packages/core/test/bot-room-work-continuity.test.js`
- `packages/core/test/bot-room-work-runtime.test.js`
- `scripts/test/bot-room-work-continuity-http.test.mjs`

### bot-row-menu

Bot 列表操作菜单

- `e2e/bot-sidebar-groups.spec.ts`

### bot-running-goal-control

Bot 运行中全面打通目标控制

- `apps/daemon/test/running-goal-control-http.test.ts`
- `apps/web-console/lib/bot-goals.test.ts`
- `apps/web-console/lib/running-goal-control.test.ts`
- `packages/core/test/bot-running-goal-control.test.js`

### bot-runtime-log-regressions

Bot 实际运行日志回归

- `packages/core/test/bot-runtime-log-regressions.test.js`

### bot-session-decisions

Bot 在同一身份的会话间找回决定

- `packages/core/test/bot-startup-summary-latency.test.js`
- `packages/core/test/history-tool-unification.test.js`

### bot-settings-flow

简化 Bot 操作与设置生效反馈

- `apps/daemon/test/bot-settings-flow.test.ts`
- `apps/web-console/lib/bot-console-selection.test.ts`
- `e2e/bot-creation-appearance.spec.ts`
- `e2e/bot-policy-and-settings.spec.ts`
- `e2e/bot-sidebar-groups.spec.ts`
- `packages/core/test/bot-settings-flow.test.js`

### bot-sidebar-child-sessions

Bot 侧栏不列出子任务会话

- `apps/web-console/lib/bot-child-tasks.test.ts`

### bot-sidebar-order

Bot 列表同一区域内拖拽排序

- `apps/web-console/lib/sidebar-order.test.ts`

### bot-skill-explicit-and-save-ux

Bot 默认技能保存反馈与明文显式调用仅手动技能

- `apps/web-console/components/BotDetailSkillPreloadControl.test.ts`
- `packages/agent-loop/test/turn-kernel-skill-appendix.test.ts`
- `packages/core/test/bot-explicit-skill-invocation.test.js`

### bot-soft-create-runtime

软萌头像可正常创建和保存

- `e2e/bot-creation-appearance.spec.ts`

### bot-soft-motion

软萌头像跟随实际工作状态动起来

- `apps/web-console/components/BotFace.render.test.ts`
- `apps/web-console/lib/e2e-migrated-contracts.test.ts`

### bot-source-authorization-continuity

Bot 已授权工作的来源连续性

- `packages/core/test/bot-source-authorization-continuity.test.js`

### bot-source-trace-pairing

跨会话原文召回与乱序工具回执

- `packages/core/test/bot-recall-replies.test.js`
- `packages/core/test/execution-findings.test.ts`

### bot-startup-summary-latency

摘要服务变慢时 Bot 启动有界等待

- `packages/core/test/bot-startup-summary-latency.test.js`

### bot-startup-trace

Bot 启动耗时分段可观测

- `apps/daemon/test/bot-startup-boot.test.ts`
- `packages/agent-loop/src/turn/prepare-startup-trace.test.ts`
- `packages/agent-loop/src/turn/startup-trace.test.ts`
- `packages/core/test/bot-startup-admit.test.ts`
- `packages/core/test/bot-startup-kernel.test.ts`
- `packages/core/test/bot-startup-prepare.test.ts`
- `packages/core/test/bot-startup-wake.test.ts`

### bot-supervision-freshness

Bot 监督状态新鲜度与回复关联

- `packages/core/test/bot-linked-watchers.test.js`
- `packages/core/test/bot-supervision-freshness.test.js`
- `packages/core/test/bot-supervision-runtime.test.js`

### bot-tasks-queue-redesign

Bot 任务与任务队列界面主从重构

- `apps/web-console/components/sections/tasks/i18n-sync.test.ts`
- `apps/web-console/lib/bot-tasks-view.test.ts`
- `apps/web-console/lib/task-queue-view.test.ts`
- `e2e/bot-tasks-ui.spec.ts`

### bot-thinking-effort

每个 Bot 的思考力度固定

- `apps/daemon/test/bot-thinking-effort-http.test.ts`
- `apps/web-console/components/bot-thinking-effort-live.test.ts`
- `apps/web-console/components/bot-thinking-effort-setting.test.ts`
- `apps/web-console/lib/bot-thinking-effort.test.ts`
- `apps/web-console/lib/page-return.test.ts`
- `packages/core/test/bot-thinking-effort.test.js`
- `packages/core/test/product-admin-tools.test.js`

### bot-work-durable-wait

Bot 任务停在持久等待上并只恢复一次

- `packages/core/test/bot-work-durable-wait.test.js`

### bot-work-restart-resume

重启后从安全检查点继续 Bot 任务

- `packages/core/test/bot-work-restart-resume.test.js`

### brief-hide-monologue

精简界面隐藏混进正文的思考独白

- `apps/web-console/lib/leaked-monologue.test.ts`

### brief-no-process-note

精简模式不显示「已收起 N 条过程」

- `apps/web-console/lib/session-brief.test.ts`

### browser-navigate-private-network

浏览器导航拒绝私网和本地文件

- `packages/core/test/browser-backend.test.js`
- `packages/core/test/browser-tools.test.js`

### bypass-full-auto

bypass 全自动与重复审批修复

- `packages/agent-loop/src/approval/auto-review.test.ts`
- `packages/agent-loop/src/runtime/tool-loop.test.ts`
- `packages/core/test/bypass-reconcile.test.js`
- `packages/core/test/lcu-computer-use.test.js`

### bypass-remote-shell

bypass 下不再为无隔离反复审批，远端查找不被本机浏览规则拦住

- `packages/agent-loop/src/tools/shell-policy.test.ts`
- `packages/core/test/model-sandbox-isolation.test.js`

### bypass-skill-write

bypass 的 Bot 写技能不再被额外确认拦住

- `packages/core/test/bypass-skill-write.test.js`

### bypass-source-scope

permissionMode=bypass 视为用户显式授权，不再被来源范围拦截

- `packages/core/test/learning-governance.test.js`

### chat-approval-inline

待审批嵌在对话流里

- `apps/web-console/lib/approval-feed.test.ts`
- `e2e/chat-approval-inline.spec.ts`

### chat-basics

对话基础体验

- `apps/web-console/lib/run-leave.test.ts`
- `e2e/chat-basics.spec.ts`
- `e2e/lab.smoke.spec.ts`
- `scripts/test/sse-disconnect.test.mjs`

### chat-bubble-written-stamp

对话气泡不展示写入时间戳

- `apps/web-console/components/chat-bubble-written-stamp.test.ts`
- `apps/web-console/lib/visible-clock.test.ts`

### chat-clean-theme

清爽的浅色阅读界面

- `apps/web-console/lib/e2e-migrated-contracts.test.ts`

### chat-column

对话区对齐与阅读留白

- `apps/web-console/lib/e2e-migrated-contracts.test.ts`

### chat-experience

对话页简洁易用

- `e2e/chat-experience.spec.ts`

### chat-file-originals

普通对话与单 Bot 的混合附件和原件追问

- `e2e/composer-attachments.spec.ts`
- `packages/core/test/chat-file-originals.test.js`
- `scripts/test/chat-attachment-restart.test.mjs`

### chat-floating-chrome

浮动聊天标题与低干扰摘要

- `e2e/bot-sidebar-groups.spec.ts`

### chat-header-menu-only

聊天顶部只保留更多入口

- `e2e/bot-sidebar-groups.spec.ts`

### chat-inline-history

单行附件入口与自动加载聊天历史

- `e2e/chat-inline-history.spec.ts`

### chat-more-menu-on-top

对话头部「⋯」更多菜单在最上层且不透明

- `apps/web-console/styles/chat-more-menu.test.ts`

### chat-page-redesign

会话页按已批准的设计稿改版

- `apps/web-console/lib/chat-page-redesign.test.ts`

### chat-reading

会话正文阅读节奏

- `apps/web-console/components/ChatMarkdownHost.test.ts`
- `apps/web-console/components/ReadableMessage.test.ts`
- `apps/web-console/lib/markdown.test.ts`
- `apps/web-console/styles/chat-prose.test.ts`

### chat-tail-kept

对话结束时助手正文留在对话里

- `apps/web-console/lib/feed-window.test.ts`
- `apps/web-console/lib/history-window.test.ts`
- `apps/web-console/lib/live-turn-session.test.ts`

### chat-width

内容展示宽度

- `apps/web-console/lib/e2e-migrated-contracts.test.ts`

### child-wake-workitem

子代理完成唤醒继续同一项工作

- `packages/core/test/bot-goals-scheduler.test.js`

### ci-action-reliability

Actions 长短验证可靠性

- `apps/web-console/lib/feed-window.test.ts`
- `e2e/chat-experience.spec.ts`
- `packages/core/test/bot-goal-result-return.test.js`
- `scripts/test/ci-action-reliability.test.mjs`
- `scripts/test/e2e-suite.test.mjs`
- `scripts/test/pr-release-paths.test.mjs`
- `scripts/test/pr-ui-e2e-paths.test.mjs`

### ci-audit-p1-p2

CI audit P1/P2 release gate hardening

- `packages/core/test/approvals-http.test.js`
- `packages/core/test/rate-limit-proxy.test.js`
- `scripts/test/base-revision.test.mjs`
- `scripts/test/ci-audit.test.mjs`

### ci-changed-tests-flake-guard

新增或改动单元测试的快速门禁重复压测防抖守卫

- `scripts/test/changed-tests-flake-guard.test.mjs`

### ci-fast-and-bihourly-gates

两分钟快速门禁与每两小时完整验证

- `scripts/test/changed-complexity.test.mjs`
- `scripts/test/ci-fast-bihourly.test.mjs`
- `scripts/test/core-unit-scope.test.mjs`
- `scripts/test/full-validation-should-run.test.mjs`
- `scripts/test/main-full-health.test.mjs`

### ci-flake-timeout-deflake

单测超时、flake 预算与手动去抖

- `scripts/test/ci-flake-health-deflake.test.mjs`

### ci-gate-10x-speedup

GitHub Actions 门禁 10 倍提速（零弱化）

- `packages/core/test/model-fallback.test.js`
- `scripts/test/ci-10x-formal.test.mjs`
- `scripts/test/ci-10x-sharding.test.mjs`
- `scripts/test/ci-10x-workflow-dag.test.mjs`
- `scripts/test/mutation-schemata.test.mjs`

### ci-gate-formal-sharding

Formal 闭集两路分片与 hardline 四路变异韧性

- `scripts/test/ci-10x-formal.test.mjs`
- `scripts/test/ci-10x-sharding.test.mjs`
- `scripts/test/ci-10x-workflow-dag.test.mjs`
- `scripts/test/ci-review-drift-signal.test.mjs`
- `scripts/test/mutation-schemata.test.mjs`

### ci-gate-tier2-10x

GitHub Actions 门禁一二档全量冲刺 10 倍提速（零弱化）

- `scripts/test/bot-http-soak-faults.test.mjs`
- `scripts/test/ci-10x-sharding.test.mjs`
- `scripts/test/ci-10x-workflow-dag.test.mjs`
- `scripts/test/ci-review-drift-signal.test.mjs`
- `scripts/test/ci-speedup-workflow.test.mjs`
- `scripts/test/core-unit-scope.test.mjs`
- `scripts/test/mutation-schemata.test.mjs`
- `scripts/test/release-workflow-policy.test.mjs`

### ci-http-fixture-timing

共享持续集成 HTTP 夹具计时

- `scripts/test/bot-http-fixed-window.test.mjs`
- `scripts/test/bot-http-soak-faults.test.mjs`
- `scripts/test/ci-http-fixture-timing.test.mjs`

### ci-parallel-validation

完整验证职责并行与覆盖率产物复用

- `scripts/test/ci-parallel-validation.test.mjs`

### ci-partition-and-env-sealing

SDK 清单、单元测试入口与临时环境密封

- `scripts/test/ci-partition-env-sealing.test.mjs`

### ci-quick-gate-checkout-resilience

快速门禁按需浅检出对比基线且取消时不误报缺产物

- `scripts/test/ensure-diff-base.test.mjs`

### ci-review-drift-signal

评审指纹不一致时不要再报一次结果缺失

- `scripts/test/ci-review-drift-signal.test.mjs`

### ci-temp-child-v8-coverage-isolation

Full validation coverage isolation for temporary fixtures

- `scripts/test/pnpm-dev-start.test.mjs`
- `scripts/test/temp-child-v8-coverage-isolation.test.mjs`

### ci-zero-coverage-complexity

零覆盖画面仍能通过复杂度门禁

- `packages/core/test/agent-inbox-claim-execute.test.js`
- `scripts/test/ci-zero-coverage-complexity.test.mjs`

### classic-solid-dark

经典主题深色用纯色

- `apps/web-console/components/classic-skin-menu.test.ts`
- `apps/web-console/lib/skin.test.ts`
- `apps/web-console/styles/glass.test.ts`

### cli-bot

命令行使用机器人

- `scripts/test/cli-bot.test.mjs`

### cli-session-permission

命令行调整会话权限

- `scripts/test/cli-permission.test.mjs`

### collaboration-quality-gates

多 Agent 交付必须通过有证据的质量门禁

- `packages/core/test/collaboration-quality-gates.test.js`

### command-hardline

危险命令硬拦截与密钥脱敏

- `packages/core/test/command-hardline.test.js`
- `packages/core/test/result-redaction.test.js`
- `packages/core/test/sandbox.test.js`

### compact-archive-pointer

压缩摘要带上原文位置

- `packages/agent-loop/src/session/auto-compact-archive.test.ts`
- `packages/core/test/compact-archive-path.test.ts`

### compact-bot-secondary-tabs

精简 Bot 能力与权限及记录页

- `apps/web-console/components/compact-bot-settings.test.ts`

### compact-bot-settings

Bot 设置优先展示基本信息与已有定时任务

- `apps/web-console/components/compact-bot-settings.test.ts`
- `apps/web-console/components/routine-editor-dialog.test.ts`

### compact-reply-spacing

同一次回复中的相邻段落保持紧凑

- `apps/web-console/lib/e2e-migrated-contracts.test.ts`

### composer-draft-per-session

聊天输入框草稿按会话隔离

- `apps/web-console/components/lite/LiteWorkspace.test.ts`
- `apps/web-console/lib/bot-opening-draft.test.ts`
- `apps/web-console/lib/composer-draft.test.ts`
- `e2e/bot-draft-and-chat-ux.spec.ts`
- `e2e/lite-console.spec.ts`

### composer-drop-retirement-soak-isolation

退役消息框拖拽并独立验证 HTTP soak 性能

- `e2e/composer-attachments.spec.ts`
- `packages/core/test/skill-router.test.js`
- `scripts/test/bot-http-soak-harness.test.mjs`
- `scripts/test/bot-http-soak-math.test.mjs`
- `scripts/test/composer-retirement-soak.test.mjs`

### composer-ime-enter

输入法确认回车不发送

- `apps/web-console/lib/composer-enter.test.ts`

### composer-quote-layout

输入栏中线对齐与不占行的消息操作

- `apps/web-console/lib/e2e-migrated-contracts.test.ts`

### connector-authorization

Lab connector authorization states and SecretVault grant

- `apps/web-console/components/ConnectorGrantCard.test.ts`
- `apps/web-console/components/ConnectorsSettingsCard.test.ts`
- `apps/web-console/lib/approval-item-view.test.ts`
- `apps/web-console/lib/connectors-grant-card.test.ts`
- `apps/web-console/lib/connectors-grant.test.ts`
- `packages/core/test/connector-registry.test.js`

### console-bot-visual

Bot 页视觉与列表状态

- `apps/web-console/components/bot-home.visual.test.ts`

### console-font-size-preference

控制台字体大小偏好

- `apps/web-console/components/classic-skin-menu.test.ts`
- `apps/web-console/lib/e2e-migrated-contracts.test.ts`
- `e2e/readability-typography.spec.ts`

### console-home-shell

控制台视觉与外壳

- `apps/web-console/components/shell/Rail.settings-icon.test.ts`
- `apps/web-console/lib/theme.home.test.ts`
- `apps/web-console/styles/home-tokens.test.ts`

### console-knowledge

知识与记忆：分层记忆、搜索与摄取设置

- `apps/web-console/components/sections/knowledge/memory-model.test.ts`
- `e2e/tasks-knowledge.spec.ts`

### console-navigation

控制台主导航与页面结构

- `apps/web-console/lib/i18n/messages.test.ts`
- `apps/web-console/lib/nav.test.ts`
- `e2e/lab.smoke.spec.ts`

### console-sections-redesign

控制台其余页面视觉与本会话始终允许

- `apps/daemon/test/session-tool-grant.test.ts`
- `apps/web-console/components/sections/console-sections.test.ts`
- `apps/web-console/lib/session-tool-grant.test.ts`
- `packages/agent-loop/src/approval/session-tool-grant.test.ts`

### console-settings

设置页渐进披露与搜索

- `apps/web-console/lib/settings-search.test.ts`
- `e2e/lab.smoke.spec.ts`

### console-skin-motion

各外观独立特效与极简黑白

- `apps/web-console/lib/skin.test.ts`

### console-skins

多套可切换外观

- `apps/web-console/lib/skin.test.ts`

### console-tasks

任务页：队列、编排运行与审批收件箱

- `apps/web-console/components/sections/tasks/i18n-sync.test.ts`
- `apps/web-console/components/sections/tasks/task-filters.test.ts`
- `apps/web-console/lib/approvals.test.ts`
- `e2e/tasks-knowledge.spec.ts`
- `packages/core/test/approvals-http.test.js`

### context-reliability

持续对话的任务保真与历史记忆找回

- `packages/agent-loop/src/approval/permission-mode.test.ts`
- `packages/agent-loop/src/session/rolling-summary.test.ts`
- `packages/core/test/bot-dual-compact.test.js`
- `packages/core/test/context-compaction-reliability.test.js`
- `packages/core/test/context-recall-parity.test.js`
- `packages/core/test/history-retrieval.test.js`
- `packages/core/test/history-tool-unification.test.js`
- `packages/core/test/memory-http-isolation.test.js`
- `packages/core/test/task-context.test.js`
- `scripts/test/context-reliability-eval.test.mjs`

### context-send-ceiling

压缩先于发送上限，任务事实有上限，已保存的 32768 生效

- `packages/core/test/context-send-ceiling.test.js`

### context-snapshot-oracle

模型上下文归一化快照

- `packages/core/test/context-snapshot-oracle.test.js`

### conversation-date-clock

续聊时日期跟现在走，不跟历史里的旧日期走

- `apps/daemon/test/session-recap-text.test.ts`
- `packages/agent-loop/src/model/summary-clock.test.ts`
- `packages/core/test/conversation-clock-request.test.js`
- `packages/core/test/conversation-clock-summary.test.js`
- `packages/core/test/room-conversation-clock.test.js`

### conversation-loop-defaults

对话默认行为要进入新对话和正在跑的普通对话

- `apps/daemon/test/loop-steer-policy.test.ts`
- `apps/web-console/lib/loop-composer-defaults.test.ts`
- `packages/agent-loop/src/recovery/repeat-guard.test.ts`

### correction-capture-hover

纠错转评测改为悬停图标

- `apps/web-console/components/correction-capture.test.ts`

### create-menu-trigger-hit-area

新增菜单展开后按钮仍可点击

- `e2e/bot-draft-and-chat-ux.spec.ts`

### cron-detail-markdown

定时任务详情直接阅读 Markdown

- `e2e/transcript-cards-ui.spec.ts`

### cron-message-details

聊天中的定时任务详情

- `e2e/transcript-cards-ui.spec.ts`

### cross-end-wire-golden

跨端流式协议与命令行冒烟

- `packages/core/test/wire-protocol-golden.test.js`
- `scripts/test/cli-smoke.test.mjs`

### daemon-blue-green-phase2a

单机蓝绿双端口热切流、双实例单活护栏、stopChild 宽限对齐与前端 draining 重连（Phase 2A）

- `apps/daemon/test/background-activation.test.ts`
- `apps/web-console/lib/play-stream-draining.test.ts`
- `apps/web-console/lib/realtime-voice.test.ts`
- `apps/web-console/lib/sse-draining.test.ts`
- `apps/web-console/lib/stage-a-sse.test.ts`
- `packages/core/test/runtime-standby-handover.test.js`
- `scripts/test/supervisor-blue-green.test.mjs`
- `scripts/test/supervisor-proxy-unit.test.mjs`

### daemon-graceful-drain-phase1

Daemon 优雅摘流、SSE/WS 排空与部署配置加固（Phase 1）

- `apps/daemon/test/graceful-shutdown-drain.test.ts`
- `scripts/test/deploy-manifests-drain.test.mjs`

### daemon-soak-and-parser-fuzz

会话泄漏浸泡与解析器变异

- `scripts/test/iqr-baseline.test.mjs`
- `scripts/test/parser-fuzz.test.mjs`
- `scripts/test/session-leak-soak.test.mjs`
- `scripts/test/sse-disconnect-leak.test.mjs`

### daydream-idle-history

每日复盘空闲时不反复读取历史

- `packages/core/test/bot-daydream-local.test.js`
- `packages/core/test/daydream-runtime.test.js`

### daydream-tick-cost

每日复盘调度不能拖死 daemon

- `packages/core/test/daydream-tick-cost.test.js`

### delete-page

Delete library pages and revoke public shares

- `apps/daemon/test/durable-page-port.test.ts`
- `packages/core/test/durable-page-port.test.js`
- `packages/core/test/page-tools.test.js`

### delivery-mapping

Kernel handoff states must not map to implement delivery success

- `packages/core/test/trajectory-handoff-delivery-mapping.test.js`

### delivery-quiet-hours

用户可见外发的全局静默时段

- `apps/daemon/test/delivery-quiet-hours-http.test.ts`
- `apps/web-console/components/DeliveryQuietHoursSettingsCard.test.ts`
- `apps/web-console/lib/delivery-quiet-hours-form.test.ts`
- `packages/capability-gateway/test/delivery-quiet-hours.test.js`

### desktop-preload-typecheck

桌面预加载脚本通过类型检查

- `apps/desktop/src/preload-typecheck.test.ts`

### desktop-safe-update

客户端手动一键更新、备份与失败回滚

- `apps/daemon/test/desktop-update-gate.test.ts`
- `apps/desktop/src/update-data-check.test.ts`
- `apps/desktop/src/update-prompt.test.ts`
- `apps/desktop/src/update-transaction.test.ts`
- `scripts/desktop/test/update-daemon.test.mjs`
- `scripts/desktop/test/update-electron-files.test.mjs`

### dev-lab-process-cleanup

开发启动器退出时完整清理子进程

- `scripts/test/dev-lab-process-cleanup.test.mjs`

### dev-tailnet-https

本地启动自动同步 Tailnet HTTPS

- `scripts/test/dev-tailnet-https.test.mjs`
- `scripts/test/dev-tailnet-start.test.mjs`

### dev-time-ci-guardrails

开发期提交前与推送前防呆钩子在本地拦住高频 CI 红灯

- `scripts/test/dev-hooks.test.mjs`

### diagnostic-safety-scope

远程诊断与后台通知保持正确权限边界

- `packages/core/test/default-deny-policy.test.js`
- `packages/core/test/skill-manifest-gate.test.js`

### dialogue-identity-evidence

对话身份记忆只从明确自述生成

- `packages/core/test/memory-family.test.js`

### discovery-default-on

能力发现总开关默认开启

- `apps/web-console/lib/discovery-default-on.test.ts`
- `packages/core/test/discovery-settings.test.js`

### domain-tools-security

领域只读工具阻止凭据外发、SSRF 重定向与 Kubernetes Secret 越权读取

- `packages/agent-homeiot/test/tools.test.js`
- `packages/agent-sre/test/tools.test.js`

### durable-agent-control-plane

Durable Agent 控制面持久化与断点续跑

- `packages/agent-loop/src/durable/durable-control-plane.test.ts`
- `packages/core/test/durable-control-plane.test.js`

### durable-agent-waits

Agent 持久化条件等待与恢复

- `packages/core/test/durable-agent-waits.test.js`
- `packages/core/test/durable-wait-chain.test.js`
- `packages/core/test/durable-wait-replay.test.js`

### durable-artifact-port

大结果落盘并按页引用

- `apps/daemon/test/durable-artifact-port.test.ts`
- `packages/core/test/durable-artifact-port.test.js`

### durable-page-port

库级持久页面与分享链接

- `apps/daemon/test/durable-page-port.test.ts`
- `packages/core/test/durable-page-port.test.js`
- `packages/core/test/page-revisions.test.js`

### durable-saga-park-reconcile

Durable persistent Saga LIFO compensation, Pivot guard, Park/Signal/Memo, and Reconcile

- `packages/agent-loop/src/durable/durable-saga-park-reconcile.test.ts`
- `packages/core/test/durable-saga-park-reconcile.test.js`

### durable-tx-tree-and-ui

Durable ownership tree, orphan abandonment, and Lab settings & time-travel UI

- `apps/daemon/test/durable-routes.test.ts`
- `apps/web-console/lib/durable.test.ts`
- `packages/agent-loop/src/durable/durable-ownership-tree.test.ts`
- `packages/core/test/durable-ownership-tree.test.js`

### durable-wait-default

Durable wait is the default Goal/Routine park path

- `packages/core/test/durable-wait-default.test.js`

### durable-workspace-rollback

Durable WorkspaceTx physical atomic rollback and cognitive-preservation folding

- `packages/core/test/durable-workspace-rollback.test.js`

### edition-profile-standard-lab

精简默认版（Standard）与高级实验版（Lab）双模式分层

- `apps/daemon/test/edition-profile-http.test.ts`
- `apps/web-console/lib/behavior-presets.test.ts`
- `apps/web-console/lib/console-mode.test.ts`
- `apps/web-console/lib/experimental-settings.test.ts`
- `apps/web-console/lib/i18n/messages.test.ts`
- `apps/web-console/lib/settings-search.test.ts`
- `packages/core/test/edition-profile-runtime.test.js`

### email-webhook-replay

邮件事件不能靠换投递号重放

- `packages/core/test/event-routine.test.js`

### eval-lifecycle-governance

真实模型评估的稳定性分层与回归判定

- `scripts/test/eval-lifecycle-fisher.test.mjs`

### eval-paired-throughput

成对会话能力评估去栅栏与有界高并发加速

- `scripts/test/eval-paired-throughput.test.mjs`

### execution-log-analysis

执行日志能查出问题并指到具体调用

- `packages/agent-loop/src/runtime/tool-loop.test.ts`
- `packages/agent-loop/src/turn/turn-start-trace.test.ts`
- `packages/core/test/execution-findings.test.ts`

### experimental-settings

设置里的实验特性菜单

- `apps/daemon/test/loop-engine-hint.test.ts`
- `apps/web-console/lib/experimental-settings.test.ts`
- `packages/core/test/experimental-switches.test.js`

### external-agent-bots

Bot 级外部 Agent 通信

- `e2e/settings-integrations.spec.ts`
- `packages/core/test/external-agent-connections.test.js`
- `packages/core/test/tool-exposure-tiers.test.js`
- `scripts/test/external-agent-bots.test.mjs`

### external-agent-task-handoff

外部 Agent 任务交接

- `e2e/settings-integrations.spec.ts`
- `scripts/test/external-agent-handoff.test.mjs`

### fake-ip-settings-wiring

Fake-IP 策略与网页搜索设置接线

- `apps/daemon/test/effective-config-fakeip.test.ts`
- `apps/web-console/components/fake-ip-mode.test.ts`
- `apps/web-console/lib/effective-config.test.ts`
- `e2e/bot-policy-and-settings.spec.ts`
- `packages/core/test/web-settings.test.js`

### feed-reading-anchor-boundary

对话侧栏调整保留实际阅读位置

- `apps/web-console/lib/feed-window.test.ts`
- `e2e/bot-draft-and-chat-ux.spec.ts`

### file-multiimage-session-memory

文件上传、多图、会话与跨会话记忆

- `packages/core/test/item1-e2e-integration.test.js`
- `packages/core/test/item1-memory-pipeline.test.js`
- `packages/core/test/item1-multiimage-session.test.js`
- `packages/core/test/item1-upload-unified.test.js`

### file-tool-boundaries

文件工具路径与符号链接边界

- `packages/core/test/file-tool-boundaries.test.js`

### fold-visible-history

折叠历史保留用户问题

- `packages/agent-loop/src/session/fold-budget.test.ts`

### ftue-wave1-onboarding-and-modals

新用户首次体验第一批修复（模型首配、首屏演示与核心弹窗）

- `apps/web-console/lib/ftue-wave1.test.ts`
- `packages/agent-loop/src/model/heuristic-demo-reply.test.ts`
- `packages/core/test/anthropic-v1-normalize.test.js`

### ftue-wave2-workspace-races-mobile

新用户首次体验第二批修复（工作区入口、竞态漏洞、手机端布局与审批群聊反馈）

- `apps/web-console/lib/ftue-wave2.test.ts`

### ftue-wave3-settings-emptystates-copy

新用户首次体验第三批修复（设置页精简、配色统一、空白页引导与文案去黑话）

- `apps/web-console/lib/ftue-wave3.test.ts`

### full-workbench-boot-and-group-rail

Full 工作台启动无误报空态与群聊隐藏右侧 Bot 信息栏

- `apps/web-console/components/live-console-ux.test.ts`

### gateway-im-security

IM 网关入站安全（验签、去重、白名单、Bot 路由）

- `packages/capability-gateway/test/feishu-anti-echo.test.js`
- `packages/capability-gateway/test/gateway-security.test.js`

### github-webhook-replay

GitHub 事件不能靠换投递号重放

- `packages/core/test/event-routine.test.js`

### global-debug-visibility

全局调试信息开关

- `apps/daemon/test/user-preferences-http.test.ts`
- `apps/web-console/components/debug-display.test.ts`
- `apps/web-console/lib/debug-display.test.ts`

### global-default-model-clarity

全局默认模型配置与群聊模型来源可见

- `apps/web-console/components/play-group/room-console.test.ts`
- `apps/web-console/lib/group-chat-view.test.ts`
- `apps/web-console/lib/model-providers.test.ts`
- `e2e/settings-models.spec.ts`
- `packages/core/test/model-providers.test.js`
- `scripts/test/bot-room-models.test.mjs`
- `scripts/test/global-default-model-routes.test.mjs`

### global-default-model-row-align

全局默认模型行左右对齐

- `e2e/settings-models.spec.ts`

### goal-evidence-review

可回退的目标交付审查

- `packages/core/test/bot-completion-reliability.test.js`
- `packages/core/test/bot-goal-boundaries.test.js`

### goal-history-toolbar-align

目标历史与标题栏按钮垂直居中

- `apps/web-console/components/GoalHistory.align.test.ts`

### goal-intake-hot-path

开轮不再等待目标判定和数据库锁

- `packages/core/test/goal-intake-hot-path.test.ts`
- `packages/core/test/goal-snapshot-busy-wait.test.ts`

### goal-restart-resume

重启后从安全检查点继续 Goal

- `packages/core/test/goal-restart-resume.test.js`

### goal-review-default

默认按交付条件审查目标

- `packages/core/test/bot-completion-reliability.test.js`

### goal-schedule-concurrency-hardening

定时任务与 Goal 并发状态一致性加固

- `apps/daemon/test/bot-delete.test.ts`
- `packages/core/test/goal-schedule-audit-cron.test.js`
- `packages/core/test/goal-schedule-audit-fencing.test.js`
- `packages/core/test/goal-schedule-audit-goals.test.js`

### goal-update-hidden

目标更新通知不在聊天里展示

- `apps/web-console/components/goal-update-presentation.test.ts`

### grok-local-history

Lab 只读查看本机 Grok Bot 会话

- `apps/web-console/lib/grok-history.test.ts`
- `e2e/chat-history-sidebar.spec.ts`

### group-active-header

群聊顶部仅显示工作中的成员

- `e2e/group-room-settings-ui.spec.ts`

### group-budget-stop-notice

群聊顶部的失败提示写明是预算停下的

- `apps/web-console/lib/room-turn-notice.test.ts`

### group-chat-settings-save

群聊设置改完可以保存

- `apps/web-console/lib/group-settings-save.test.ts`
- `e2e/room-settings-e2e.spec.ts`

### group-chat-sidebar-placement

群聊可置顶并可拖入功能分组

- `apps/web-console/lib/room-sidebar-placement.test.ts`
- `packages/core/test/bot-functional-groups.test.js`

### group-command-same-as-dm

群里的命令跟该 Bot 单聊同一套放行

- `packages/core/test/group-command-scope.test.js`

### group-face

群聊行展示成员头像

- `apps/web-console/lib/group-members.test.ts`

### group-member-quiet

群聊成员区只留成员本身的信息

- `apps/web-console/components/play-group/room-console.test.ts`
- `apps/web-console/lib/group-chat-view.test.ts`

### group-member-sections

群成员分成已在群里和添加成员

- `apps/web-console/components/play-group/room-console.test.ts`

### group-mode-explanations

群聊回复模式与运行限制说明

- `e2e/group-room-settings-ui.spec.ts`

### group-reply-mode

群聊回复模式

- `apps/web-console/lib/group-reply-mode.test.ts`
- `packages/core/test/group-reply-mode.test.js`
- `scripts/test/group-reply-mode-routes.test.mjs`

### group-settings-clarity

群聊设置分区与成员提及清理

- `e2e/group-room-settings-ui.spec.ts`

### hide-approval-continue

聊天不展示审批自动合成的续跑用户消息

- `apps/web-console/lib/approval-continue.test.ts`

### hide-dev-overlays

本地页面不展示开发浮层

- `apps/web-console/lib/dev-overlays.test.ts`

### history-startup-contention

后台调度期间打开历史会话

- `e2e/chat-history-sidebar.spec.ts`
- `packages/core/test/bot-goals-scheduler.test.js`
- `packages/core/test/daydream-tick-cost.test.js`

### idle-bot-goal-scheduler

空闲 Bot 的目标历史不阻塞 Lab

- `packages/core/test/bot-goals-scheduler.test.js`
- `packages/core/test/bot-goals.test.js`

### jev-model-settings

在模型设置中配置 Jev 评估

- `e2e/settings-models.spec.ts`

### knowledge-library-dirs

本地资料目录进入知识库并可检索

- `apps/daemon/test/library-pick-http.test.ts`
- `apps/web-console/components/sections/knowledge/library-dirs-model.test.ts`
- `apps/web-console/lib/i18n/messages.test.ts`
- `packages/core/test/library-folder-picker.test.js`
- `packages/core/test/library-index.test.js`

### lab-auth-and-route-access

控制台鉴权与接口访问隔离

- `e2e/lab.smoke.spec.ts`
- `scripts/test/route-access-contract.test.mjs`

### lab-auth-loading-recovery

网页登录检查可恢复

- `e2e/bot-notices-auth.spec.ts`

### lab-bootstrap-retry

工作台启动失败后恢复

- `e2e/lab-bootstrap-retry.spec.ts`

### lab-library-pages

Lab library Pages panel (list / open / share / rotate / delete / create / edit)

- `apps/web-console/components/sections/knowledge/LibraryPagesPanel.render.test.ts`
- `apps/web-console/components/sections/knowledge/library-pages-actions.test.ts`
- `apps/web-console/components/sections/knowledge/library-pages-model.test.ts`

### lab-performance-regression-gate

固定基准拦截 Lab 性能退化

- `apps/web-console/lib/bot-opening-draft.test.ts`
- `e2e/bot-draft-and-chat-ux.spec.ts`
- `scripts/test/lab-performance-gate.test.mjs`
- `scripts/test/lab-performance-history.test.mjs`
- `scripts/test/lab-performance-homepage.test.mjs`
- `scripts/test/lab-performance-session.test.mjs`

### lab-poll-crash-diagnostics

轻量会话列表与客户端异常诊断

- `apps/daemon/test/lab-diagnostics.test.ts`
- `apps/web-console/lib/client-errors.test.ts`
- `e2e/ops.spec.ts`

### lab-registered-machines

Lab Settings → Tools → Registered Machines panel

- `apps/web-console/components/sections/settings/machines/registered-machines-actions.test.ts`
- `apps/web-console/components/sections/settings/machines/registered-machines-model.test.ts`

### lab-startup-timing

Lab 会话显示启动耗时

- `apps/web-console/lib/turn-feed-stats.test.ts`

### langfuse-delivery-health

Langfuse 实际上报状态与超时

- `apps/daemon/test/langfuse-delivery.test.ts`
- `apps/web-console/components/langfuse-delivery-status.test.ts`
- `packages/core/test/langfuse-settings.test.js`

### lcu-app-grant

桌面操作应用授权：全自动免审批，批准一次后同会话记住

- `packages/core/test/lcu-computer-use.test.js`

### lcu-chat-startup

普通聊天和 Bot 消息复用已发现的桌面能力

- `packages/core/test/lcu-computer-use.test.js`

### lcu-computer-use

本机 LCU 桌面操作接入

- `e2e/settings-tools.spec.ts`
- `packages/agent-loop/src/runtime/tool-loop.test.ts`
- `packages/core/test/lcu-computer-use.test.js`

### library-icloud-config

iCloud 知识库目录可以保存，不存在的目录要说明找不到

- `apps/web-console/components/sections/knowledge/library-icloud-config.test.ts`
- `packages/core/test/library-icloud-config.test.js`

### library-index-keeps-serving

资料目录很多时保存和健康检查仍然能返回

- `packages/core/test/library-index.test.js`

### library-index-yield

保存知识库目录不堵住访问

- `apps/daemon/test/library-index-yield.test.ts`
- `packages/core/test/library-index.test.js`

### lite-minimal-console

极简控制台默认首页与配置共享

- `apps/web-console/components/lite/LiteSidebar.test.ts`
- `apps/web-console/components/lite/LiteWorkspace.test.ts`
- `apps/web-console/components/shell/Rail.settings-icon.test.ts`
- `apps/web-console/lib/home-route.test.ts`
- `apps/web-console/lib/lite/session-list.test.ts`
- `apps/web-console/styles/lite.test.ts`
- `e2e/lite-console.spec.ts`

### lite-sidebar-loading-empty

Lite 侧边栏首屏加载期间不闪烁空态提示

- `apps/web-console/components/live-console-ux.test.ts`

### live-bot-quality

真实 Bot 任务评估与版本准入

- `scripts/test/live-bot-quality.test.mjs`

### live-console-perf-and-ux

本地真实控制台性能瘦身与加载空态/布局修复

- `apps/daemon/test/live-console-perf.test.ts`
- `apps/web-console/components/live-console-ux.test.ts`

### local-source-unlock

本机只读命令在批准后能真正执行（来源范围审批匹配、审批卡、已保存 direct 不再 Auto-review）

- `packages/agent-loop/src/approval/auto-review.test.ts`
- `packages/core/test/local-source-unlock.test.js`

### login-mandatory-skill

捆绑 login 强制技能可加载并解锁登录面

- `packages/core/test/login-mandatory-skill.test.js`

### long-session-compact

长会话能真正做摘要而不是只丢历史

- `packages/core/test/long-session-compact.test.ts`

### loop-native-media

SDK 原生多模态文件理解

- `packages/agent-loop/src/assembly/native-media.test.ts`
- `packages/agent-loop/src/model/native-media.test.ts`
- `packages/core/test/context-stack.test.js`

### loop-prefix-cache

稳定前缀和技能目录不在每轮重做

- `packages/agent-loop/src/turn/prepare-input-cache.test.ts`
- `packages/core/test/loop-prefix-cache.test.ts`

### mac-retina-text-readability

Mac Retina 屏幕文字可读性优化

- `apps/web-console/lib/e2e-migrated-contracts.test.ts`
- `e2e/readability-typography.spec.ts`

### macos-app-control

macOS 应用控制（外层宿主）

- `e2e/settings-tools.spec.ts`
- `packages/core/test/app-control.test.js`

### magpie-cache-monitor

监控本机 Lab 的实际模型缓存命中率

- `e2e/ops.spec.ts`
- `scripts/test/magpie-cache-monitor.test.mjs`
- `scripts/test/magpie-cache-policy.test.mjs`
- `scripts/test/magpie-cache-source.test.mjs`
- `scripts/test/route-access-contract.test.mjs`

### mandatory-skill-gate

高危面必须先加载对应技能

- `packages/core/test/mandatory-skill-gate.test.js`

### memory-components-upgrade

Agent 记忆组件全面升级（FTS 原始检索、Daydream 纠错、增量 Wiki、紧凑索引与学习闭环）

- `apps/daemon/test/memory-components-routes.test.ts`
- `apps/web-console/components/sections/knowledge/memory-settings-controls.test.ts`
- `packages/core/test/daydream-audit-and-goal.test.ts`
- `packages/core/test/memory-components-e2e.test.ts`
- `packages/core/test/memory-dashboard-and-steering.test.ts`
- `packages/core/test/memory-history-fts-search.test.ts`
- `packages/core/test/memory-learning-loop-and-concurrency.test.ts`
- `packages/core/test/memory-wiki.test.ts`

### memory-deletion-suppression

删除记忆后阻止自动写回

- `e2e/reliability-governance.spec.ts`
- `packages/core/test/memory-deletion-suppression.test.js`

### message-body-search

按消息正文搜索可见会话

- `apps/daemon/test/message-search.test.ts`

### message-search-ui

对话页搜索消息正文

- `apps/web-console/components/MessageSearch.render.test.ts`

### micro-compact-stub-wording

微压缩占位只说明工具输出被省略

- `packages/agent-loop/src/session/tool-result-stub.test.ts`

### mobile-chat-density

窄屏对话区优先展示聊天记录

- `apps/web-console/components/mobile-chat-density.test.ts`

### mobile-console

控制台移动端布局

- `e2e/mobile-console.spec.ts`

### model-fallback

备用模型自动切换

- `e2e/settings-models.spec.ts`
- `packages/core/test/model-fallback.test.js`

### model-retry-progress

临时模型故障延长退避并展示重试进度

- `e2e/chat-stream-ui.spec.ts`
- `packages/agent-loop/src/runtime/model-retry-progress.test.ts`
- `packages/agent-loop/src/runtime/turn-retries.test.ts`
- `packages/agent-loop/src/turn/kernel.test.ts`
- `packages/core/test/model-fallback.test.js`

### model-sandbox-isolation

命令隔离由对话里的 Agent 自己选

- `apps/web-console/lib/sandbox-settings-copy.test.ts`
- `packages/core/test/model-sandbox-isolation.test.js`

### multi-os-narrow-contract

多操作系统窄合约

- `scripts/test/multi-os-contract-workflow.test.mjs`

### multi-page-live-session

多个网页同时看到流式结果和页面状态

- `apps/web-console/lib/run-leave.test.ts`
- `packages/core/test/multi-page-live-session.test.js`

### multimodal-chat-flow

对话流多模态（图片优化、音视频双轨补齐、Gemini 原生与上下文缓存管理）

- `apps/daemon/test/multimodal-media-routes.test.ts`
- `apps/web-console/components/MediaPartPlayer.test.ts`
- `apps/web-console/components/MediaSettingsCard.test.ts`
- `apps/web-console/components/ModelProvidersCard.test.ts`
- `apps/web-console/components/lite/LiteWorkspace.test.ts`
- `apps/web-console/components/lite/lite-media.test.ts`
- `apps/web-console/lib/media-utils.test.ts`
- `apps/web-console/lib/use-voice-recorder.test.ts`
- `apps/web-console/lib/user-message-actions.test.ts`
- `packages/agent-loop/src/model/duration-token.test.ts`
- `packages/agent-loop/src/model/gemini-mini-boundary.test.ts`
- `packages/agent-loop/src/model/gemini-native.test.ts`
- `packages/agent-loop/src/turn/media-budget.test.ts`
- `packages/core/test/bot-fork-image-isolation.test.js`
- `packages/core/test/multimodal-cache-and-normalization.test.ts`
- `packages/core/test/multimodal-catalog-routing.test.ts`
- `packages/core/test/multimodal-ingestion.test.ts`
- `packages/core/test/multimodal-model-catalog-routing.test.ts`
- `packages/core/test/multimodal-runtime-context.test.ts`

### necessary-tool-injection

只把当前任务需要的工具定义交给模型

- `packages/core/test/deferred-tool-load.test.js`
- `packages/core/test/necessary-tool-injection.test.js`

### no-windows-desktop-pack

不再打 Windows 桌面安装包

- `scripts/desktop/test/targets.test.mjs`

### normal-session-request-budget

普通会话请求不超过窗口的 20%

- `packages/core/test/normal-request-budget.test.js`

### npm-auto-publish

公开 npm 包自动发布

- `scripts/test/npm-publish-workflow.test.mjs`

### ops-console

运维页：系统健康总览与轨迹浏览

- `apps/web-console/lib/effective-config.test.ts`
- `apps/web-console/lib/evolution-results.test.ts`
- `apps/web-console/lib/nav.test.ts`
- `apps/web-console/lib/ops-health.test.ts`
- `apps/web-console/lib/trace-groups.test.ts`
- `e2e/ops.spec.ts`
- `packages/core/test/evolution-surface.test.js`
- `scripts/test/evolution-surface-guard.test.mjs`

### ops-session-trace-repair

运维会话轨迹能定位没看过的对话

- `apps/web-console/components/ops-session-trace.test.ts`
- `apps/web-console/lib/trace-groups.test.ts`
- `apps/web-console/lib/trace-page.test.ts`
- `packages/agent-loop/src/runtime/tool-loop.test.ts`
- `packages/core/test/bot-goal-routing-runtime.test.js`
- `packages/core/test/session-trace-repair.test.js`

### outbound-draft-edit-identity

外发草稿可编辑预览，并显示将以哪个身份发送（Draft → Confirm → Send 之上）

- `apps/web-console/components/sections/tasks/OutboundDraftCard.render.test.ts`
- `apps/web-console/lib/outbound-draft-preview.test.ts`
- `packages/capability-gateway/test/outbound-draft-edit-identity.test.js`
- `scripts/test/outbound-draft-human-release.test.mjs`

### outbound-send-mandatory-skill

捆绑 outbound-send 强制技能可加载并解锁外发面

- `packages/core/test/outbound-send-mandatory-skill.test.js`

### outbound-style-sample-hint

外发前建议先采样同渠道近期消息，只提示语气，不改已编正文

- `apps/web-console/components/sections/tasks/OutboundDraftCard.render.test.ts`
- `apps/web-console/lib/outbound-draft-preview.test.ts`

### outer-skin-picker

外层外观设置可选中

- `apps/web-console/components/classic-skin-menu.test.ts`
- `apps/web-console/components/shell/Rail.foot-menu.test.ts`
- `apps/web-console/lib/skin.test.ts`

### page-revisions

Page revision history (list / get / restore)

- `apps/web-console/components/sections/knowledge/library-pages-actions.test.ts`
- `packages/core/test/page-revisions.test.js`
- `packages/core/test/page-tools.test.js`

### page-share-html

Public library page share HTML (read-only)

- `apps/daemon/test/durable-page-port.test.ts`
- `packages/core/test/page-share-html.test.js`

### page-tools

助手可调用的库级页面工具

- `packages/core/test/page-tools.test.js`

### payment-mandatory-skill

捆绑 payment 强制技能可加载并解锁支付面

- `packages/core/test/payment-mandatory-skill.test.js`

### pg18-v44-bootstrap

PostgreSQL 空库引导与检索回填不破坏数据

- `packages/core/test/pg-migrations-unit.test.js`
- `packages/core/test/v44-search-text-fts.test.js`
- `scripts/test/backfill-search-text.test.mjs`

### play-context-replay

Play 上下文回放

- `apps/web-console/lib/context-stack-replay.test.ts`
- `packages/core/test/context-snapshots.test.js`

### play-context-stack

Play 右侧栏模型上下文

- `apps/web-console/lib/context-stack-bar.test.ts`
- `packages/core/test/context-stack.test.js`

### play-feed-window

对话记录按页加载并窗口渲染

- `apps/web-console/lib/feed-window.test.ts`
- `packages/core/test/visible-message-page.test.js`

### play-group-delete-menu

群聊行的删除收进更多菜单

- `apps/web-console/components/play-group/PlayBotGroupList.test.ts`
- `e2e/bot-sidebar-groups.spec.ts`

### play-rail-default-closed

对话页右侧栏默认关闭

- `apps/web-console/lib/play-rail-open.test.ts`

### play-sidebar-collapse

对话页会话列表可收起

- `apps/web-console/lib/play-sidebar-collapsed.test.ts`

### pm2-service

用 PM2 启动并管理服务

- `scripts/test/pm2-service.test.mjs`

### pnpm-migration

全仓库迁移至 pnpm 并完成回归

- `scripts/test/dev-lab-port-retry.test.mjs`
- `scripts/test/pnpm-dev-start.test.mjs`
- `scripts/test/pnpm-migration.test.mjs`

### pr152-approval-followups

Consistent approval decisions and cancelled parked work

- `packages/agent-loop/src/runtime/tool-loop.test.ts`
- `packages/core/test/bot-work.test.js`

### prd-catalog-concurrent-idempotency

PRD 目录生成并发幂等且不制造误报脏文件

- `scripts/prd/prd-catalog-concurrency.test.mjs`

### prd-test-trace

产品需求与测试对照

- `scripts/prd/prd-trace.test.mjs`

### product-prd

产品需求目录

- `scripts/prd/prd-catalog.test.mjs`

### prompt-builder-cache-bounds

提示构建器按会话缓存有上限

- `packages/core/test/prompt-builder-cache-bounds.test.js`

### prompt-write-receipt-no-redundant-lookup

写入工具已返回成功回执时不引导多余回查

- `packages/core/test/prompt-builder.test.js`

### question-context

按问题选取群聊与共享背景

- `packages/core/test/bot-functional-groups.test.js`
- `packages/core/test/l5-host-wiring.test.js`

### quiet-goal-results

目标结果不再默认要求人工核对

- `apps/web-console/components/GoalHistory.results.test.ts`
- `apps/web-console/components/bot-work/BotGoals.panel.test.ts`
- `packages/core/test/bot-goal-live-chain.test.js`
- `packages/core/test/quiet-goal-notice.test.js`

### r5-19-agent-native-email

Agent native email inbox (product-domain)

- `packages/core/test/agent-inbox-port.test.js`

### r5-21-check-email-inbox-availability

Independent check_email_inbox_availability tool

- `packages/core/test/agent-inbox-port.test.js`

### r5-22-outbound-from-claimed

Outbound email from=claimed when ChannelSpec.from empty

- `packages/capability-gateway/test/outbound-email-from-claimed.test.js`
- `packages/core/test/agent-inbox-port.test.js`

### r5-23-daemon-claimed-from

Daemon delivery port wires claimedFrom from AgentInboxPort

- `apps/daemon/test/delivery-claimed-from.test.ts`

### r5-24-outbound-email-reply

Outbound email reply threading (inReplyTo / Re subject)

- `packages/capability-gateway/test/outbound-email-reply.test.js`

### r5-25-reply-draft-ingress

Reply draft ingress + Lab thread preview

- `apps/web-console/components/sections/tasks/OutboundDraftCard.render.test.ts`
- `packages/capability-gateway/test/channel-webhook-inbound-thread.test.js`
- `packages/capability-gateway/test/reply-draft-ingress.test.js`

### r5-26-inbound-refs

Inbound References/In-Reply-To persist + auto-draft References chain

- `packages/capability-gateway/test/channel-webhook-inbound-refs.test.js`
- `packages/capability-gateway/test/inbound-refs-draft.test.js`
- `packages/core/test/agent-inbox-inbound-refs.test.js`

### rail-foot-menu

侧栏底部收成悬停菜单

- `apps/web-console/components/shell/Rail.foot-menu.test.ts`

### rail-foot-theme

侧栏底部主题按钮能切换

- `apps/web-console/lib/skin.test.ts`

### rail-settings-icon

侧栏设置入口使用设置图标

- `apps/web-console/components/shell/Rail.settings-icon.test.ts`

### realtime-agent-v2

升级全双工实时语音为双脑 RealtimeAgent（上下文统一、按需检索与工具热挂载、异步目标编排、审批与全双工传输）

- `apps/daemon/test/realtime-voice-bridge.test.ts`
- `apps/daemon/test/realtime-voice-floor.test.ts`
- `apps/daemon/test/realtime-voice-gateway.test.ts`
- `apps/daemon/test/realtime-voice-routes.test.ts`
- `apps/daemon/test/realtime-voice-tool-policy.test.ts`
- `apps/daemon/test/realtime-voice-ws.test.ts`
- `apps/web-console/components/RealtimeVoiceBar.test.ts`
- `apps/web-console/components/bot-work/BotGoals.panel.test.ts`
- `apps/web-console/lib/realtime-voice-audio.test.ts`
- `apps/web-console/lib/realtime-voice.test.ts`
- `packages/core/test/realtime-voice-brain-compiler.test.ts`
- `packages/core/test/realtime-voice-stt-media.test.ts`

### realtime-voice

接入全双工实时音频模型（OpenAI Realtime GA / fish-realtime）

- `apps/daemon/test/realtime-voice-bridge.test.ts`
- `apps/daemon/test/realtime-voice-routes.test.ts`
- `apps/web-console/components/RealtimeVoiceBar.test.ts`
- `apps/web-console/components/RealtimeVoiceSettingsCard.test.ts`
- `apps/web-console/lib/realtime-voice-audio.test.ts`
- `apps/web-console/lib/realtime-voice.test.ts`
- `packages/core/test/realtime-voice-settings.test.ts`

### reasoning-replay-separation

历史思考不冒充已发布正文

- `packages/agent-loop/src/model/reasoning-replay.test.ts`
- `packages/core/test/model-adapters.test.js`

### recap-content-only

回顾有内容才展示

- `apps/web-console/components/session-recap-bar.test.ts`

### recap-next-action

回顾之后推荐下一步行动

- `apps/daemon/test/composer-hint.test.ts`
- `apps/daemon/test/session-recap-text.test.ts`
- `apps/web-console/lib/composer-next-hint.test.ts`

### recap-request-lifecycle

主动回顾正常生成与取消

- `apps/daemon/test/session-recap-yield.test.ts`

### refresh-keeps-agent-run

刷新页面不终止正在进行的对话

- `apps/web-console/lib/run-leave.test.ts`
- `e2e/bot-switch-live-turn.spec.ts`
- `scripts/test/sse-disconnect.test.mjs`

### registered-machine-desktop-agent

Desktop agent long-connect for personal registered machines (non-SSH)

- `apps/daemon/test/desktop-agent-http.test.ts`
- `packages/core/test/registered-machines-agent-backend.test.js`
- `packages/core/test/registered-machines-daemon-http-sse-adapter.test.js`

### registered-machine-live-backend

Live SSH backend for personal registered machines (not Factory SSH)

- `packages/core/test/registered-machines-ssh-backend.test.js`

### registered-machine-phone-local

Phone registered machines via device-local tools (non-SSH, read-only default)

- `apps/daemon/test/device-local-http.test.ts`
- `packages/core/test/registered-machines-phone-local.test.js`

### remotevm-no-host-downgrade

microVM 命令不会悄悄改在宿主机上跑

- `packages/core/test/remote-vm-microvm-exec.test.js`

### remove-needs-confirm

列表里的移除需要再确认一次

- `apps/web-console/lib/armed-delete.test.ts`

### request-context-events

连续工具调用期间的来源和时间

- `packages/agent-loop/src/model/reasoning-replay.test.ts`
- `packages/core/test/conversation-clock-request.test.js`

### request-metric-follows-turn

已发送请求指标随所选轮变化

- `apps/web-console/lib/request-metric-turn.test.ts`
- `e2e/chat-stream-ui.spec.ts`

### responses-session-phase-cache

Responses 连续工具轮次的阶段状态与前缀缓存

- `packages/agent-loop/src/model/reasoning-replay.test.ts`
- `packages/core/test/conversation-clock-request.test.js`
- `packages/core/test/prompt-builder.test.js`

### risk-advisory-ui

对话里的运行策略提醒

- `apps/web-console/lib/risk-advisory.test.ts`
- `e2e/transcript-cards-ui.spec.ts`

### rotate-page-share

Rotate library page share links without deleting content

- `apps/daemon/test/durable-page-port.test.ts`
- `packages/core/test/durable-page-port.test.js`
- `packages/core/test/page-tools.test.js`

### routine-failure-governance

例行任务连续故障治理

- `e2e/reliability-governance.spec.ts`
- `packages/core/test/routine-failure-governance.test.js`
- `packages/core/test/routine-lease.test.js`
- `packages/core/test/routine-room-delivery.test.js`

### routine-owner-permission

定时任务沿用 Bot 免审批

- `packages/core/test/routine-owner-permission.test.js`

### routine-precheck-fail-closed

例行预检失败不唤醒模型

- `packages/core/test/routine-precheck.test.js`

### routine-quiet-chat

无结论的定时回执不进主对话

- `apps/web-console/components/routine-quiet-chat.test.ts`
- `packages/core/test/routine-lifecycle.test.js`

### routine-strict-precheck

严格例行预检与持久游标

- `e2e/reliability-governance.spec.ts`
- `packages/core/test/routine-failure-governance.test.js`
- `packages/core/test/routine-precheck.test.js`
- `packages/core/test/routine-strict-precheck.test.js`

### routine-weekday-daytime-default

新建例行任务默认工作日白天

- `apps/web-console/lib/routine-weekday-daytime.test.ts`
- `packages/core/test/routine-weekday-daytime.test.js`
- `scripts/test/routine-weekday-daytime.test.mjs`

### rsibench-budget-enforcement

编排与蜂群执行的美元成本预算汇总与硬性拦截

- `packages/core/test/orchestration-engine.test.js`
- `packages/core/test/orchestration-swarm-budget.test.js`
- `packages/core/test/swarm-executor.test.js`

### rsibench-domain-prompt-isolation

领域与受限工具会话的提示段隔离及领域默认技能注入

- `packages/core/test/prompt-builder.test.js`
- `packages/core/test/prompt-section-policy.test.js`

### rsibench-eval-config-surface

评测对比持久化配置白名单扩展与 PR 评测触发路径覆盖

- `packages/core/test/eval-compare-whitelist.test.js`

### rsibench-eval-maa

评估机制触发审计、兄弟轨迹离线对照与首轮早筛

- `packages/core/test/eval-regret-diff.test.js`
- `packages/core/test/eval-sibling-contrast.test.js`

### rsibench-eval-trace-retention

评测工作进程配置保留、脱敏追踪摘要留存与基线底线校验加固

- `packages/core/test/eval-worker-trace-retention.test.js`

### rsibench-final-state-audit

Bot 目标终态动作证据覆盖与验证新鲜度审计

- `packages/core/test/bot-completion-reliability.test.js`
- `packages/core/test/bot-final-state-audit.test.js`

### rsibench-kernel-telemetry-budget

轮次启动追踪稳定前缀指纹与目录上下文窗口预算解析

- `packages/agent-loop/src/turn/turn-start-trace.test.ts`
- `packages/core/test/context-window-resolve.test.js`

### rsibench-observation-archive

归档超长工具结果预览保留头尾与真实查阅指引

- `packages/core/test/paged-artifact.test.js`

### rsibench-sandbox-silent-success

沙箱与命令执行缺少成功证据时默认判失败

- `packages/core/test/bash-execution-result.test.js`
- `packages/core/test/sandbox-silent-success.test.js`

### rsibench-self-heal-inheritance

自愈修复合入与重启继承链路修复

- `packages/core/test/self-heal-executors.test.js`
- `packages/core/test/supervisor-restart-auth.test.js`

### rsibench-skill-boundary

技能触发词词边界匹配与领域手册默认候选

- `packages/core/test/builtin-skills.test.js`
- `packages/core/test/lean-default-skills.test.js`

### rsibench-token-cost

模型 Token 成本参考价格目录升级与边界安全分段前缀匹配

- `packages/agent-loop/src/model/token-cost.test.ts`
- `packages/core/test/token-cost.test.js`

### runtime-diagnostics-skill

Agent Home 故障排查技能

- `packages/core/test/runtime-diagnostics-skill.test.js`

### runtime-gap-closures

事件密钥、内置工具名、发布脚本环境、只读 MCP、HTTP 来源与幂等并发

- `packages/core/test/runtime-gap-closures.test.js`
- `scripts/test/bot-release-spawn-env.test.mjs`

### sanctum-skin

圣所外观可切换且不覆盖原主题

- `apps/web-console/components/ThemeSettingsCard.skin.test.ts`
- `apps/web-console/lib/skin.test.ts`

### sandbox-enforcement-hardening

系统沙箱在工作区覆盖密钥目录时仍然拦住秘密，容器隔离不会悄悄直接执行

- `packages/core/test/os-sandbox-e2e.test.js`

### saved-sandbox-mode-constrains-shell

已保存的隔离方式约束 shell

- `apps/web-console/components/os-sandbox-reason.test.ts`
- `apps/web-console/lib/os-sandbox-reason.test.ts`
- `apps/web-console/lib/sandbox-settings-copy.test.ts`
- `packages/core/test/model-sandbox-isolation.test.js`
- `packages/core/test/saved-sandbox-mode.test.js`

### scheduler-db-lock

调度写目标时不再因数据库锁失败

- `packages/core/test/scheduler-db-lock.test.ts`

### schema-upgrade-safety

数据库升级不丢数据

- `packages/core/test/bot-memory-namespace.test.js`
- `packages/core/test/schema-migrations.test.js`
- `scripts/test/bot-migration-rollback.test.mjs`
- `scripts/test/bot-pinned-checkout.test.mjs`
- `scripts/test/schema-migration-snapshots.test.mjs`
- `scripts/test/schema-snapshot-freshness.test.mjs`

### secure-form

对话里的单字段安全表单

- `apps/daemon/test/user-vault-http.test.ts`
- `apps/web-console/lib/secure-form-card.test.ts`
- `packages/core/test/secure-form.test.js`

### secure-form-multi

对话里的多字段安全表单

- `apps/daemon/test/user-vault-http.test.ts`
- `apps/web-console/lib/secure-form-card.test.ts`
- `packages/core/test/secure-form-multi.test.js`

### secure-form-short-digit-leak

短数字验证码不因编号或时间被误判为泄露

- `packages/core/test/secure-form-short-digit-leak.test.js`

### secure-form-vault

Secure Form fill-from-Vault

- `apps/daemon/test/user-vault-http.test.ts`
- `apps/web-console/lib/secure-form-card.test.ts`
- `packages/core/test/secure-form-vault.test.js`

### semantic-tool-repeat-guard

共享内核与核心运行时的语义工具重复检测、防僵尸熔断与深层序列化加固

- `packages/agent-loop/src/assembly/max-host.test.ts`
- `packages/agent-loop/src/durable/durable-control-plane.test.ts`
- `packages/agent-loop/src/recovery/repeat-guard.test.ts`
- `packages/agent-loop/src/recovery/safe-json.test.ts`
- `packages/agent-loop/src/recovery/session-loop-guard.test.ts`
- `packages/agent-loop/src/tools/shell-policy.test.ts`
- `packages/agent-loop/src/turn/kernel.test.ts`
- `packages/agent-loop/src/turn/repeat-guard-kernel.test.ts`
- `packages/core/test/team-repeat-abort-status.test.js`

### session-brief

会话可以只看关键信息

- `apps/web-console/components/SessionBriefDisclosure.test.ts`
- `apps/web-console/lib/session-brief.test.ts`

### session-eval-baseline

会话评估能留下基准并发现短板

- `scripts/test/session-eval-baseline.test.mjs`

### session-eval-lift

会话评估能区分能力提升和下降

- `scripts/test/harness-quality.test.mjs`
- `scripts/test/session-eval-lift.test.mjs`
- `scripts/test/session-eval-suites.test.mjs`

### session-lifecycle-state-consistency

生命周期验证发现的结束原因与部分审批状态一致性修复

- `packages/core/test/approval-admission-race.test.js`
- `packages/core/test/session-lifecycle-state-consistency.test.js`

### session-lifecycle-verification

会话生命周期验证：取消、重试与审批恢复

- `scripts/test/session-lifecycle-verification.test.mjs`

### session-multiprocess-concurrency-verification

多进程并发验证：写入占用、迟到结果与审批恢复

- `scripts/test/session-multiprocess-concurrency-mutations-verification.test.mjs`
- `scripts/test/session-multiprocess-concurrency-verification.test.mjs`

### session-multiprocess-state-consistency

多进程会话状态一致性修复

- `packages/agent-loop/src/turn/kernel.test.ts`
- `packages/core/test/approval-admission-race.test.js`
- `packages/core/test/multiprocess-stream-fence.test.js`
- `packages/core/test/writer-claim.test.js`
- `scripts/test/session-multiprocess-concurrency-verification.test.mjs`

### session-obsidian

将当前会话正文存入 Obsidian

- `apps/web-console/components/correction-capture.test.ts`
- `packages/core/test/session-obsidian.test.js`

### session-restart-recovery-state-consistency

重启恢复发现的运行状态、审批衔接与未确认工具结果修复

- `scripts/test/session-restart-recovery-verification.test.mjs`

### session-restart-recovery-verification

进程重启恢复验证：运行中、重试等待与等待审批

- `scripts/test/session-restart-recovery-verification.test.mjs`

### session-review-runtime

会话复盘中的工具选择、请求预算和启动观测

- `packages/core/test/bot-startup-kernel.test.ts`
- `packages/core/test/local-source-unlock.test.js`
- `packages/core/test/normal-request-budget.test.js`
- `packages/core/test/skill-load-recovery.test.js`
- `packages/core/test/skill-manifest-gate.test.js`

### settings-categories

设置页「行为 / 安全 / 工具 / 集成」分类易用化

- `apps/web-console/lib/i18n/settings-entries.test.ts`
- `apps/web-console/lib/settings-fields.test.ts`
- `e2e/settings-categories.spec.ts`

### settings-models-onboarding

设置：模型向导、首次引导、搜索与保存状态

- `apps/web-console/lib/gateway-settings.test.ts`
- `apps/web-console/lib/model-providers.test.ts`
- `apps/web-console/lib/settings-search.test.ts`
- `e2e/settings-models.spec.ts`

### shared-chat-header

会话和群聊统一浮动顶部

- `e2e/group-room-settings-ui.spec.ts`

### shared-info-compact

共享信息紧凑入口

- `apps/web-console/components/SharedFactsPanel.test.ts`
- `e2e/bot-draft-and-chat-ux.spec.ts`

### shared-skill-exact-id

共享技能精确标识可加载

- `packages/core/test/skill-load-recovery.test.js`

### shared-test-support-and-spawn-gate

共享测试支撑与生产代码裸子进程启动门禁

- `scripts/test/check-raw-spawn.test.mjs`
- `scripts/test/support-contract.test.mjs`

### shell-output-untrusted-fence

命令输出作为不可信内容围栏后再给模型

- `packages/core/test/bash-execution-result.test.js`
- `packages/core/test/external-content.test.js`

### shopping-mandatory-skill

捆绑 shopping 强制技能可加载并解锁购物面

- `packages/core/test/shopping-mandatory-skill.test.js`

### sidebar-unified-menu

统一群聊和分组菜单

- `apps/web-console/lib/e2e-migrated-contracts.test.ts`

### sidechat

对话和 Bot 的原文批注与跨会话侧聊

- `apps/daemon/test/sidechat-http.test.ts`
- `apps/web-console/lib/sidechat-anchor.test.ts`
- `apps/web-console/lib/sidechat-editor.test.ts`
- `e2e/sidechat-core.spec.ts`
- `e2e/sidechat.spec.ts`
- `packages/core/test/sidechat-store.test.js`

### sidechat-concurrency

侧聊凝练和删除期间保持用户的最新操作

- `apps/daemon/test/sidechat-http.test.ts`
- `packages/core/test/sidechat-store.test.js`

### sidechat-delete

删除会话中的侧聊批注

- `apps/daemon/test/sidechat-distill-cancel.test.ts`
- `apps/daemon/test/sidechat-http.test.ts`
- `e2e/sidechat-core.spec.ts`
- `packages/core/test/sidechat-store.test.js`

### sidechat-learning

侧聊的掌握、一句话批注和引用回主线

- `apps/daemon/test/sidechat-http.test.ts`
- `apps/web-console/lib/sidechat-learning.test.ts`
- `e2e/sidechat-learning.spec.ts`
- `packages/core/test/sidechat-store.test.js`

### simplify-hotpath-and-cleanup

热路径暗雷修复、假功能清理与配置瘦身

- `apps/daemon/test/startup-settings.test.ts`
- `packages/agent-loop/src/runtime/tool-loop.test.ts`
- `packages/agent-loop/src/streaming/repetition-watchdog.test.ts`
- `packages/core/test/simplify-daemon-cleanup.test.js`
- `packages/core/test/simplify-hotpath-fixes.test.js`

### single-host-bot-completion

单机 Bot 工作收尾与默认入口

- `apps/web-console/lib/nav.test.ts`
- `e2e/bot-draft-and-chat-ux.spec.ts`
- `e2e/bot-first-task-onboarding.spec.ts`
- `e2e/lab.smoke.spec.ts`
- `packages/core/test/bot-linked-watchers.test.js`
- `packages/core/test/routine-result-isolation.test.js`
- `scripts/test/dev-lab-process-cleanup.test.mjs`

### skill-capture-dismissal

技能沉淀完成提示可收起和关闭

- `e2e/skill-cards-ui.spec.ts`

### skill-capture-intent-confirmation

模型判断技能沉淀并在提炼前请求确认

- `e2e/skill-cards-ui.spec.ts`
- `packages/core/test/skill-capture-http.test.js`
- `packages/core/test/skill-capture.test.js`

### skill-capture-save

技能沉淀确认后能把正文存下来

- `packages/core/test/skill-capture.test.js`

### skill-discovery-continue

辅助技能未命中时继续当前任务

- `packages/core/test/skill-load-recovery.test.js`

### skill-manifest-boundary

技能能力边界

- `packages/core/test/skill-manifest-gate.test.js`
- `packages/core/test/skill-manifest.test.js`

### skill-operation-card-dismissal

技能管理结果可收起关闭且不干扰对话

- `e2e/skill-cards-ui.spec.ts`

### skill-operation-confirm-bar

技能操作确认后收成可关闭的小横条

- `apps/web-console/components/skill-operation-card-model.test.ts`

### skill-pending-retry

技能待确认请求重新授权

- `packages/core/test/agent-skill-management.test.js`

### skill-proposals

技能提案审批

- `e2e/skill-proposals.spec.ts`
- `packages/core/test/skill-proposals.test.js`

### skin-mode-adapt

非经典外观适配深浅色

- `apps/web-console/lib/skin.test.ts`

### slack-events-inbound

Slack Events 入站按线程唤醒例行任务

- `packages/capability-gateway/test/slack-events-inbound.test.js`

### software-egress-reserved-tools

软件出站地址与内置工具名

- `packages/core/test/software-egress-reserved-tools.test.js`

### stage-a-im-context-kb-bridge

阶段 A：统一 IM、上下文图 v0.3 与企业知识库提案闭环

- `apps/daemon/test/stage-a-im-cg-eakb-routes.test.ts`
- `apps/web-console/components/sections/knowledge/EakbProposalsPane.test.ts`
- `packages/capability-gateway/test/feishu-anti-echo.test.js`
- `packages/core/test/context-graph-v03-client.test.js`
- `packages/core/test/eakb-knowledge-pr-bridge.test.js`
- `packages/core/test/im-fabric.test.js`

### stage-a-p0-flywheel

阶段 A+ P0 自治飞轮：真实 Bot 接入 IM/BBS、结贴自动蒸馏与实时 SSE 推流

- `apps/daemon/test/stage-a-p0-flywheel-http.test.ts`
- `apps/web-console/components/EakbSettingsCard.test.ts`
- `apps/web-console/components/sections/knowledge/ImChannelPane.test.ts`
- `apps/web-console/components/sections/knowledge/StageABridgePanel.test.ts`
- `apps/web-console/lib/eakb.test.ts`
- `apps/web-console/lib/stage-a-sse.test.ts`
- `packages/core/test/im-bot-bridge.test.js`
- `packages/core/test/im-tools.test.js`

### stage-a-web-console-ui

阶段 A 三系统闭环 Web 控制台界面（IM / 上下文图 v0.3 / 企业知识库提案）

- `apps/daemon/test/stage-a-client-daemon-http.test.ts`
- `apps/web-console/components/EakbSettingsCard.test.ts`
- `apps/web-console/components/sections/knowledge/ContextGraphV03Pane.test.ts`
- `apps/web-console/components/sections/knowledge/KnowledgeSection.test.ts`
- `apps/web-console/components/sections/knowledge/StageABridgePanel.test.ts`
- `apps/web-console/components/sections/knowledge/ThreeSystemHealthStrip.test.ts`
- `apps/web-console/lib/eakb.test.ts`
- `apps/web-console/lib/nav.test.ts`
- `apps/web-console/lib/stage-a-bridge.test.ts`
- `e2e/stage-a-bridge.spec.ts`

### startup-invariants-compact

启动时校验压缩策略、稳定前缀与重复守卫

- `packages/core/test/startup-invariants.test.js`

### steer-timeline-order

实时插话前后的回复保持时间线位置

- `apps/web-console/lib/steer-timeline-order.test.ts`

### steer-tool-continuity

插话即时入会话与按工具取消

- `packages/agent-loop/src/runtime/tool-loop.test.ts`
- `packages/agent-loop/src/turn/kernel.test.ts`
- `packages/core/test/steer-tool-continuity.test.js`
- `packages/core/test/tool-wave-close.test.js`

### stream-live-status

生成中的速度与正在做什么

- `apps/web-console/components/StreamLiveStatus.test.ts`
- `apps/web-console/lib/stream-live-status.test.ts`

### stream-text-once

流式输出时助手文字只出现一次

- `apps/web-console/lib/live-stream-once.test.ts`

### subagent-delegation

委派子任务的上下文隔离、权限收敛与重启未知态

- `packages/core/test/subagent-delegation-policy.test.js`

### supervisor-pm2-cluster

PM2 集群模式启动监督进程

- `scripts/test/supervisor-pm2-entry.test.mjs`

### system-context-cards

会话摘要与 Jev 提示卡片

- `apps/web-console/lib/system-context-notice.test.ts`
- `e2e/transcript-cards-ui.spec.ts`

### system-message-ui

统一聊天系统消息展示

- `apps/web-console/components/goal-update-presentation.test.ts`
- `apps/web-console/lib/system-message-kind.test.ts`
- `e2e/transcript-cards-ui.spec.ts`

### test-isolation-process-groups

测试目录隔离与临时服务进程组回收

- `scripts/test/env-sanitizer-parity.test.mjs`
- `scripts/test/process-group-lifecycle.test.mjs`

### thinking-effort

思考力度

- `apps/daemon/test/thinking-effort-http.test.ts`
- `apps/web-console/components/thinking-effort-settings.test.ts`
- `packages/agent-loop/src/model/reasoning-effort.test.ts`
- `packages/core/test/thinking-effort-settings.test.js`
- `packages/core/test/thinking-effort-turn.test.js`

### tool-call-pairing-batch-dedup

同批重复工具结果去重（验证试点发现 F-1）

- `packages/agent-loop/src/runtime/tool-loop.test.ts`

### tool-call-pairing-verification

工具调用与结果配对验证试点

- `scripts/test/tool-call-pairing-verification.test.mjs`

### tool-exposure-tiers

工具三层分类与独立的渐进和全量提供方式

- `e2e/settings-tools.spec.ts`
- `packages/core/test/jev-points.test.js`
- `packages/core/test/tool-exposure-tiers.test.js`

### tool-loop-same-call

工具循环按同一次调用判断

- `packages/agent-loop/src/recovery/repeat-guard.test.ts`
- `packages/agent-loop/src/recovery/session-loop-guard.test.ts`
- `packages/agent-loop/src/turn/repeat-guard-kernel.test.ts`
- `packages/core/test/session-loop-guard.test.js`

### tool-observation-thumbnails

工具观察截图缩略图

- `apps/web-console/lib/chat-images.test.ts`

### tool-progress-guard

重复工具调用按实际进展判断

- `packages/agent-loop/src/recovery/session-loop-guard.test.ts`
- `packages/agent-loop/src/turn/repeat-guard-kernel.test.ts`
- `packages/core/test/session-loop-guard.test.js`

### tool-step-git-checkpoints

外部宿主级每步工具调用隐藏 Git 快照与安全回滚

- `apps/daemon/test/git-checkpoints-http.test.ts`
- `apps/web-console/lib/git-checkpoints.test.ts`
- `packages/core/test/git-checkpoints-runtime.test.js`
- `packages/core/test/git-checkpoints.test.js`

### trace-stream-retention

恢复路径消息身份与长句复读保护

- `packages/agent-loop/src/streaming/repetition-watchdog.test.ts`
- `packages/agent-loop/src/turn/kernel.test.ts`
- `packages/core/test/bot-startup-kernel.test.ts`

### trajectory-handoff-explicit

Explicit trajectory handoff enablement, tool intersection, and role pin

- `packages/agent-loop/src/trajectory-handoff/config.test.ts`
- `packages/agent-loop/src/trajectory-handoff/plan-commit.test.ts`
- `packages/agent-loop/src/trajectory-handoff/tool-entry.test.ts`
- `packages/agent-loop/src/turn/kernel-handoff.test.ts`
- `packages/core/test/trajectory-handoff-explicit.test.js`

### turn-end-actions

完整回复结束后才在末尾显示操作

- `apps/web-console/components/ReplyQuote.test.ts`
- `apps/web-console/components/correction-capture.test.ts`
- `apps/web-console/lib/e2e-migrated-contracts.test.ts`
- `apps/web-console/lib/reply-end-actions.test.ts`

### unattended-stream-observation

后台运行保持流式观察与复读保护

- `packages/core/test/multi-page-live-session.test.js`

### unified-bot-goal-lifecycle

统一 Bot 目标生命周期与归档展示

- `apps/daemon/test/unified-goal-lifecycle.test.ts`
- `apps/web-console/lib/bot-goals.test.ts`
- `e2e/bot-goals-ui.spec.ts`
- `packages/core/test/bot-goal-projection.test.js`
- `packages/core/test/bot-goal-runtime.test.js`
- `packages/core/test/bot-goals.test.js`

### unlimited-bot-rounds

Bot 对话轮和执行轮默认不限

- `packages/core/test/bot-rooms.test.js`
- `packages/core/test/unlimited-bot-rounds.test.ts`

### unlimited-execution-steps

默认不限单次执行步数

- `apps/web-console/lib/unlimited-execution-steps.test.ts`
- `e2e/bot-policy-and-settings.spec.ts`
- `packages/core/test/bot-policy.test.js`
- `packages/core/test/bot-room-wave-dispatch.test.js`
- `packages/core/test/routine-lifecycle.test.js`
- `packages/core/test/runtime.test.js`

### unlimited-file-multiturn-extract

大文件无大小限制流式上传与多轮按需内容提取

- `apps/web-console/lib/attachment-upload.test.ts`
- `apps/web-console/lib/daemon-proxy.test.ts`
- `packages/core/test/bot-policy.test.js`
- `packages/core/test/unlimited-head-readers.test.js`
- `packages/core/test/unlimited-multiturn-extract.test.js`

### untrusted-cwd-default-deny

不可信内容不能带出工作目录或执行动态代码

- `packages/core/test/default-deny-policy.test.js`
- `packages/core/test/default-deny-shell.test.js`

### upstream-replay-gates-faults

上游回放的逐帧闸门与故障脚本

- `packages/agent-loop/src/model/upstream-replay.test.ts`
- `packages/core/test/upstream-replay.test.js`

### upstream-resilience

上游模型异常时的稳健性

- `apps/web-console/lib/stream-segments.test.ts`
- `packages/agent-loop/src/model/upstream-replay.test.ts`
- `packages/agent-loop/src/runtime/turn-retries.test.ts`

### user-message-actions

自己发送的消息支持复制和重试

- `apps/web-console/lib/user-message-actions.test.ts`
- `e2e/user-message-actions.spec.ts`

### user-preference-sync

用户长期偏好入库与迁移

- `apps/daemon/test/user-preferences-http.test.ts`
- `apps/web-console/components/classic-skin-menu.test.ts`
- `apps/web-console/lib/user-preferences.test.ts`

### user-vault-ref-fill

User Vault reference fill (distinct from secret-vault)

- `packages/core/test/user-vault.test.js`

### user-vault-tools

User Vault assistant tools and Lab reference-fill

- `apps/daemon/test/user-vault-http.test.ts`
- `apps/web-console/lib/user-vault.test.ts`
- `packages/core/test/vault-tools.test.js`

### web-console-component-coverage

Web 控制台组件测试能记到真实画面覆盖

- `apps/web-console/components/ChatMarkdownHost.test.ts`
- `apps/web-console/components/a2ui/A2uiSurface.test.ts`
- `apps/web-console/components/os-sandbox-reason.test.ts`
- `scripts/test/web-console-tsx-coverage.test.mjs`

### whole-reply-hover

同一条 Bot 回复共享悬停操作

- `apps/web-console/lib/reply-end-actions.test.ts`

### worktree-workspace-build

集成工作树独立构建

- `scripts/test/build-workspace.test.mjs`
