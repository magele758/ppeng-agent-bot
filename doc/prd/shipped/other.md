<!-- 本文件由 scripts/prd/build-catalog.mjs 生成，不要手改。改验收规格或技能说明后重新运行该脚本。 -->

## a2ui-drafts-snapshots-charts
A2UI 表单草稿防丢、活跃卡片快照投影与轻量原生图表表格

那你实现一下1，2，3，用herdr-flow，然后部署到Ubuntu2上，记得这个是ppeng-agent-core的，他有rules

## acceptance-gate
验收标准门禁（需求 → 可执行验收用例）

Phase 2 — 把用户需求变成可执行的验收标准，负责人只评审验收用例（不看代码），
发布门禁证明每一条已批准的标准都有通过的测试。

## agents-clean-layout
Bot 管理页清爽布局

这个界面里很多ui都是乱的，检查优化一下

## agents-management
Bots / Agents / Teams / Skills 管理页清晰易用

让创建/管理 bot、agent、team、skill 清晰、容易：卡片/列表总览加搜索，创建流程只要求最少必填字段并把其余放进「高级」，
空状态要有清晰指引，team 图要易读。

## always-on-reliability
常驻 Agent 的恢复、通知、长期评测、缓存诊断与压缩契约

我觉得这5个点分析的都挺好的，帮我全都实现把

## app-frosted-glass
整个应用是毛玻璃

我要整个应用是毛玻璃效果

## approval-explanations
审批操作与风险说明

这里给的信息太杂了，要告知我风险的原因，以及具体要执行什么，可以让模型来解释这个，避免搞不清楚为啥

## approval-sandbox-matrix
Shell 审批对齐与分组审批矩阵

对齐 bash、后台命令和取证命令的审批策略，并补上分组审批矩阵。
curl 管道进 shell、sudo、进程替换拉取脚本、yarn publish、rm 这类高危命令，不能借后台命令或取证命令绕过批准。
矩阵要覆盖权限模式 plan、ask、acceptEdits、auto、bypass，已保存隔离方式 auto、direct、os、container，以及动作 bash、后台命令、取证命令、写文件、读文件、搜索文件。
同一审批流依次先拒绝再批准：第一次拒绝不执行，第二次批准执行，随后同一工具、同一隔离不再重复询问。

## ask-user-live-stream
回答追问后继续看到生成内容

Bug: after the user answers an ask_user approval (回复并继续), the backend keeps streaming output, but the Lab chat frontend does not continue updating. The user can see the run still producing on the backend.
After approve/deny of ask_user, the UI must attach again to the live output stream (or must never have detached) so new assistant tokens and tool events show up without a manual refresh.

## auto-review-authorized-by
Auto-review 批准回执记录授权引用

Persist authorizedBy: string[] on approval / Auto-review receipts (批准回执). When a high-risk tool call is escalated or approved under an owner authorization chain, the stored approval/receipt must record which owner message/card ids authorized it — Grok-aligned audit trail, not a UI clone.
Tools that mutate under owner authority accept optional authorizedBy: string[] (max 4): owner message ids (e.g. tNu…) and/or answered-card ids (e.g. tNsM…).
A helper/subagent may only cite p-prefixed ids it was given by its parent (do not invent or scrape chat history for ids).
When Auto-review creates / resolves an approval receipt for a high-risk Shell/MCP call, persist the cited authorizedBy on that receipt so later audit can answer "which owner messages authorized this?".
Missing authorizedBy must remain legal (omit / empty); do not break existing approve flows.
Do not treat authorizedBy as a bypass of Auto-review: soft-block → card → approve still required for high-risk calls. authorizedBy is an audit citation, not a skip-gate flag.

## auto-review-shell-mcp
Auto-review 工具级审批卡（高危 Shell/MCP）

Auto-review / tool-level approval card aligned with Grok behavior:
Lab already has approvals/Risk/approve; tree has NO AutoReview / request_smart_mode.
Slice: high-risk spawn/Shell/MCP default-block → native approval card → same-action retry with approval flag; denial = final; no bypass routes.
Accept: risky shell/MCP blocked by default, card shown, same-params retry after approve, deny terminal.
Auto-review approval cards must clearly show a kind badge (Shell vs MCP / tool kind) and the human-readable blockReason from the Auto-review gate, so the owner can decide without guessing why it blocked.

## auto-source-continuity
Auto 对话连续执行

auto的权限太低了，一点也不auto，这种怎么都要我审批，简直不能用，导致我只有bypass的能用

## background-job-notice
后台任务回执保留系统身份

这个是什么东西
那你分多个Agent修复一下问题

## background-job-restart
重启后中断无人执行的后台命令

如果bot在执行过程中，服务重启了，之前的任务就直接停了，重启之后，也没有继续执行。后台命令在进程死亡后不能永远停在运行中，也不能被自动再执行一遍。

## bg-run-host-park
Host parks durable wait for owned bg_run

Under an active Goal or Routine, bg_run should host-park a durable wait (hostParked)
so the model does not need a second wait_for round. Fewer watch loops; quieter complete.

## bombadil-bot-stability
Bot 切换稳定性探索

那你开发一下，给当前项目加入看看是否可以提升稳定性测试

## bots
Bot 名册、互发消息与权限

用户可以创建多个长期存在的 Bot，每个 Bot 有自己的对话、记忆、模型和权限档位；
Bot 之间可以互相发消息协作，危险的权限需要明确确认。

## brief-hide-monologue
精简界面隐藏混进正文的思考独白

只看关键信息时，中文回答后面那段英文思考不要再当正文展示

## brief-no-process-note
精简模式不显示「已收起 N 条过程」

聊天里「已收起 N 条过程」的折叠块，在精简模式下应完全不渲染任何 UI（包括标题行和展开内容）；非精简模式保持不变。

## browser-navigate-private-network
浏览器导航拒绝私网和本地文件

Fix: browser navigation must reject private, loopback, link-local, and CGNAT addresses (use the repo's isPrivateOrReservedIp) and must reject file:// URLs. Do not add a new env flag; the existing private-network allow switch may stay if it already exists, but the default remains deny. Acceptance-first, user asked to fix now, tests first.

## child-wake-workitem
子代理完成唤醒继续同一项工作

Feature (minimal mergeable slice OK): Child-agent wake carries/continues WorkItem (work association) properly.
When a child/subagent/fork finishes or emits a wake, the parent resume path preserves workRef/parentWorkRef (or equivalent goal/execution correlation) so the continued work is the same WorkItem, not a detached orphan session.
Wake payload / service.wake / wait evidence must continue the owning Goal/Routine execution fence (revision, correlationId, session scope) — no silent drop of work identity across child→parent wake.
Cover concurrent-fork and goal_dispatch child session waits: wake resumes the correct owner once with evidence; wrong owner/revision rejected.
Tests proving: child completion wake continues parent workRef; missing/mismatched work association fails closed; no double-wake.
No new WorkItem table/system. No RAW_AGENT_* flags.

## classic-solid-dark
经典主题深色用纯色

经典主题黑色要纯色的，不要搞一些毛玻璃效果。

## cli-bot
命令行使用机器人

当前项目的cli模式，是否完整？分多个agent去检查下入口、功能、链路、以及新加入的bot模式是否支持在cli模式里使用？如果要能使用，要做什么？分多个agent去快速排查和补齐

## cli-session-permission
命令行调整会话权限

当前项目的cli模式，是否完整？分多个agent去检查下入口、功能、链路、以及新加入的bot模式是否支持在cli模式里使用？如果要能使用，要做什么？分多个agent去快速排查和补齐

## collaboration-quality-gates
多 Agent 交付必须通过有证据的质量门禁

那就按你建议的顺序，先把 Swarm 和 Orchestrator 的质量门禁补齐，再用真实多 Agent 任务验证完整交付闭环，做完审查、提交并合并。然后帮我建一个excalidraw的架构图的稿子，帮我把项目完整的架构和模块链路都画好

## command-hardline
危险命令硬拦截与密钥脱敏

无论 Agent 处在哪个权限档位（包括 bypass），都不能执行毁灭性的系统命令；
命令输出里的密钥不能回流给模型。

## connector-authorization
Lab connector authorization states and SecretVault grant

The Lab Connectors panel shows a visible authorization state for every connector:
needsAuth (credential required, no SecretVault reference yet), needsGrant (a
reference is present, or no secret is required, and the user has not granted),
and granted. One-click grant posts only a SecretVault name or an existing
credential reference. Secret values never enter the grant record, the public
list, or the model prompt. The same grant is available on the chat surface:
a needsAuth or needsGrant card shows Grant, and Grant posts only a SecretVault
name to the existing grant route.

## context-reliability
持续对话的任务保真与历史记忆找回

那你分多个agent， 去把需要做的任务都完成，然后做一下回归和验证

## context-send-ceiling
压缩先于发送上限，任务事实有上限，已保存的 32768 生效

Fix:
6. A canonical bot turn must not fail with context-length exceeded before the 50% compact tier can run, on the default 131072 window and on a small window. Compact first, then apply the send ceiling. Do not delete the latest user message. Do not change the 20% normal-session cap or the 50/85 ratios.
7. Task facts injected into the system prompt need a hard size cap so they cannot by themselves blow the normal-session 20% pin set and force the whole history to be sent. Keep the latest user message.
8. A saved fallback context window of exactly 32768 must be honored if the user saved it. Do not treat 32768 as an unsaved placeholder anymore (the old placeholder bug). Default when unset stays resolveMaxContextTokens (131072).
No new RAW_AGENT_* feature flags. Acceptance-first, user asked to fix now, tests first.

## context-snapshot-oracle
模型上下文归一化快照

实现模型上下文归一化快照渲染器与请求读取器（P1-3）。
同一段将要送给模型的上下文，在工作目录、临时目录、UUID、会话号或时间戳不同时，可读快照必须逐字节一致。
稳定系统文案只显示版本标签，不把全文写进快照；动态段只保留结构标签。
工具默认只列出排序后的名字。记忆和工作日志默认收成标签，点名的关键标记可以保留。
token 估算数字不进入快照。长工具结果收成字节标签，被省略的工具结果保留 stub 标记。
技能附录和记忆只出现在用户侧记忆槽，不混进开头的系统提示。
线上请求的开头系统提示是稳定版本标签，每轮变化的内容进入最新用户消息的 runtime_context，工具名清单与语义层一致。
子会话第一轮看不到父会话原文，开场是委派任务，工具里没有 memory_set，但有检索工具。
双档压缩交给摘要模型的入参含 tool-stub 标记，并保留预期的窗口结构。

## conversation-date-clock
续聊时日期跟现在走，不跟历史里的旧日期走

我发现一个问题，bot对于对话中的日期很不敏感，如果历史对话里有日期了，过几天回来对话，一般日期都会不对，这个问题怎么解决？深度分析一下，然后分多个Agent去修复这个问题

## conversation-loop-defaults
对话默认行为要进入新对话和正在跑的普通对话

检查设置页「对话默认行为」里的配置，以及这个页面里的配置是否都生效了。感觉没有生效；而且改了「工作中发来新消息」（新消息是否转向）也没有办法保存。
这一页有：默认任务模式、默认技能范围、重复检测、工作中发来新消息。底部写着「已保存，立即生效」。
找出这四项各自是否保存且生效。存不住的要能保存并在刷新后还在；标了立即生效但运行时不读的，接到现有读取路径。已经生效的不要改行为。若「已保存」在请求失败时仍出现，改成失败可见。
对话里系统气泡写着：执行已停止。[recovery] Stopped: tool "edit_file" failed 8 times in a row。用户把重复检测设成了关闭，问这样还会停吗？若是另一条规则，关掉重复检测不会放行这种连续失败停止；不要为了让这个例子继续跑下去而关掉失败熔断。

## correction-capture-hover
纠错转评测改为悬停图标

用户指着助手气泡旁一直显示的按钮「纠错转评测」（button.btn.btn-ghost.btn-sm，组件 CorrectionCapture），说这个太重了。改成 hover 才展示的图标，不要一直展示文字按钮。

要做成：
- 不显示「纠错转评测」文字，也不占一整行文字按钮。
- 已经说完的助手回复，末尾直接看到小图标，不靠悬停才出现，移开鼠标后图标仍在。
- 点图标仍展开原来的表单，保存、字段、出现条件都不变：正在输出的消息、用户消息仍然没有这个入口。
- 图标要有可访问名称，文案走 i18n，不要硬编码新的中英文。不要改评测保存逻辑。

## create-menu-trigger-hit-area
新增菜单展开后按钮仍可点击

按你分析的优先级，把这七个问题完整修掉，补齐跨状态、跨执行入口和跨用户的回归测试，再审查一遍整个链路，没问题就提交 PR 合并。

## cron-detail-markdown
定时任务详情直接阅读 Markdown

这个有点丑，markdown要能正确渲染，这个弹窗都是展示定时任务的内容，就不用额外套框了

## cron-message-details
聊天中的定时任务详情

这种定时任务不用展示全内容，只展示是哪个定时任务的，点击再用弹窗显示详情，免得占用太多视图

## cross-end-wire-golden
跨端流式协议与命令行冒烟

统一 SSE 解析与 ModelStreamChunk 跨端契约并补 Golden 与 CLI 冒烟。

参考 tmp/testing-audit/cli-web-ui-e2e-protocol.md，实施 P0 协议修复 F5 + P2-6 跨端协议 Golden + P1-5 极小变形（CLI 非交互冒烟）。

【必须完成】
1. 先写 acceptance/cross-end-wire-golden.yaml（status: approved -> 完工改 implemented，notes 含 assumedApproval: standing-order-2026-10-22）。
2. 补齐命令行客户端的流式事件契约：加上与内核一致的模型重试进度与助手消息已保存。
3. 对齐网页端与命令行端的 SSE 解析：对 CRLF/LF、半包切断在空行中间、非法 JSON、注释行、多事件连续帧产生字节/结构完全一致的事件输出。
4. 新增共享跨端 Golden：覆盖正文增量、推理增量、工具开始、工具参数增量、模型重试、流重置、助手已保存、界面卡片消息、结束，以及半包切片和非法 JSON 忽略；界面卡片覆盖创建、组件更新、删除，且目录标识符合规范。仅在显式要求重录时才重写 Golden。
5. 同一份 SSE Golden 驱动服务端写出、命令行解析、网页解析，三方严格一致；命令行事件种类覆盖内核定义的全部片段；同一份界面卡片 Golden 校验通过且目录标识一致。
6. 进程级非交互 CLI 冒烟：无参数 / 帮助 / 未知命令的退出码与用法文本。不依赖外部服务，不引入伪终端。

## daemon-blue-green-phase2a
单机蓝绿双端口热切流、双实例单活护栏、stopChild 宽限对齐与前端 draining 重连（Phase 2A）

Phase 2A 在不引入外部基础设施的前提下，通过 supervisor 内置轻量本地代理实现单机蓝绿双端口零中断热切流，
消除双实例短暂共存期的 SQLite 与后台调度冲突，修复 stopChild() 2 秒硬杀缺陷，并让前端 SSE 消费端在收到
draining 事件时静默平滑重连。

## daemon-graceful-drain-phase1
Daemon 优雅摘流、SSE/WS 排空与部署配置加固（Phase 1）

Phase 1 要求守护进程停机时立即摘流并有限时地排空活跃 SSE 和实时语音 WebSocket 连接，同时加固 K8s 与 Helm 的探针、终止时序及单卷重建策略。

## daemon-soak-and-parser-fuzz
会话泄漏浸泡与解析器变异

落地会话泄漏 Soak、SSE 断连句柄差分、5 解析器变异 Fuzz 与 IQR 基准。
参考会话泄漏与解析器变异的性能内存审计，实施零外部 fuzz 依赖的浸泡与变异：全部基于本仓现有 node --expose-gc、mulberry32，以及 Linux /proc/self/fd 或 macOS /dev/fd。
浸泡必须在缺少 global.gc 时明确失败并提示 --expose-gc；支持会话数、预热、采样间隔、外部输出目录、每会话堆预算和 RSS 比值。
循环使用生产运行时和独立临时目录创建会话、写入固定消息、跑 heuristic 一轮、销毁并清理。每个检查点强制回收后采样堆、RSS、文件句柄和 SQLite 关闭情况。
预热后每会话保留堆斜率不超预算，文件句柄和未关闭数据库净增长归零（允许正负 1 的瞬态抖动，连续两次上升失败），RSS 比值不超过 1.2，结果写到指定的外部目录。
历史基准增加超阈值失败，并记录重新打开已有 SQLite 库到首次翻出 50 条历史的冷开耗时。
样本少于 5 个时明确拒绝做 IQR；样本足够时用 1.5 倍四分位距滤掉离群值再取中位数，并按默认 15% 容差和基线比较。
用确定性种子变异 5 个已导出解析器（SSE 同时覆盖控制台和 daemon 客户端、A2UI、工具参数、Markdown、命令硬线）。有界单测里每个解析器 200 次且总耗时小于 5 秒：不挂起、不抛未文档化异常、Markdown 无未转义脚本或 javascript 链接、工具 JSON 深度不超过 32、A2UI 不接受未注册目录。夜间可按种子跑满 60 秒。
连续打开并立刻拆掉 30 次 SSE 流后，文件句柄回到基线，会话监听数不随连接次数增长。
小规模浸泡（25 次会话加 5 次预热）证明零文件句柄泄漏和报告结构。
夜间定时和手动工作流跑 200 次会话泄漏浸泡和 60 秒解析器变异，失败时上传最小复现输入。

## daydream-idle-history
每日复盘空闲时不反复读取历史

是不是还额外触发了一个竞态的问题？我看现在经常无法打开网页？
本机 Lab 首页白屏或打不开

## daydream-tick-cost
每日复盘调度不能拖死 daemon

怎么我本地的bot都不显示了？赶紧看看可能是其他agent搞的

## daydream-unlimited-resume
每日复盘移除额度并续跑

先把额度管理的能力去掉吧，以后有需要再加

## default-super-bot
默认 Super Bot 的状态查看、派工与结果汇总

我觉得有几个关键点，你补充分析一下：一个bot是可以持续一直对话的，他的记忆和历史会话管理，现在是否能满足，定时任务，以及跟其他bot的通信的模式，组群会话的能力是否能支持，以及调用各种其他软件的能力，这几个点先补充一下，然后bot模式可以先默认加一个super bot，作为老大，他可以管理以及和任意的bot通信，分多个agent去完成这个分析

## delete-page
Delete library pages and revoke public shares

Implement the smallest correct cut for r5-5 delete_page (store/port delete + admin DELETE /api/library/pages/:id + tool delete_page; share read 404 after delete).
Run focused unit + acceptance tests for delete_page (delete then list omits; get/share 404; missing id fails without mis-delete; admin DELETE; public share read-only) with nice and low concurrency.

## delivery-mapping
Kernel handoff states must not map to implement delivery success

Kernel done is local completion only; never map answered, capped, failed,
cancelled, timed_out, awaiting_coordinator, or bare kernel done to implement
delivery success.

## delivery-quiet-hours
用户可见外发的全局静默时段

UserDeliveryPort 是用户可见外发的唯一出口。配置了全局静默时段后，窗口内不立即发送，
而是暂存（保留人工批准），窗口结束后自动发出；窗口外与未启用时行为不变。
Add a Lab settings card for delivery quiet-hours, wired to the existing UserDeliveryPort quiet-hours API.
Lab UI shows a settings card where the user can view/edit quiet-hours (enable/disable, schedule/window as the API already supports).
Card reads/writes only through the existing quiet-hours API. i18n zh+en.

## desktop-preload-typecheck
桌面预加载脚本通过类型检查

分多个agent去彻底解决这几个问题

## desktop-safe-update
客户端手动一键更新、备份与失败回滚

那你帮我把一键更新做出来，更新前自动备份，保留我的正式数据，失败能回滚，由我点击更新才执行。

## dev-lab-process-cleanup
开发启动器退出时完整清理子进程

之前开发启动器退出后残留 Next 子进程、重启端口漂移的问题修好了吗？没修好的话继续修，补上回归测试，review 通过后合并，再验证本地重启。

## dev-tailnet-https
本地启动自动同步 Tailnet HTTPS

把 HTTPS 和 Tailscale 访问整合到项目启动流程里，以后 pnpm run dev 启动就能直接访问，端口变化也自动更新转发地址。别泄露隐私

## dev-time-ci-guardrails
开发期提交前与推送前防呆钩子在本地拦住高频 CI 红灯

不能在开发的时候加固或者提醒吗？现在天天 action 都在报错，根本没起到保护的作用，要在提交和推送阶段就把高频 CI 失败拦在本地并给出明确修复指引。

## diagnostic-safety-scope
远程诊断与后台通知保持正确权限边界

那你分多个Agent修复一下问题

## dialogue-identity-evidence
对话身份记忆只从明确自述生成

这种错误信息是怎么加入到记忆里的？检查下

## discovery-default-on
能力发现总开关默认开启

能力发现 / tool_search 的总开关要默认开启。

## domain-tools-security
领域只读工具阻止凭据外发、SSRF 重定向与 Kubernetes Secret 越权读取

SRE 与 HomeIoT 领域工具默认免审批运行，模型可控的参数不能把请求重定向到任意主机、
不能把环境中的认证凭据发往未配置服务器、也不能通过 HTTP 3xx 重定向探查内网或窃取元信息。
k8s_get 必须保持只读边界：禁止通过参数覆盖 kubeconfig、禁止位置参数偷渡 flag 或额外资源、
禁止读取任意拼写形式的 Kubernetes Secret。

## edition-profile-standard-lab
精简默认版（Standard）与高级实验版（Lab）双模式分层

通过正交的后端运行档位（standard / lab）与前端控制台模式（standard / lab），让项目默认呈现清爽、零调优的精简日常版，同时一键可切回包含全部高级/实验能力的 Lab 版，核心对话与工具能力零降级。

## email-webhook-replay
邮件事件不能靠换投递号重放

Fix: email webhook HMAC must cover X-Ppeng-Delivery (or equivalent delivery id) the same way GitHub now covers delivery id. Replaying within 5 minutes with the same signature and a new delivery id must not wake a second routine. Do not weaken Slack or the GitHub format from #114. No new env vars. Acceptance-first, user asked to fix now, tests first. Open a PR and merge when the relevant checks are green. Do not publish npm. Do not edit browser, cron secretEnv, compact, or the web console.

## eval-lifecycle-governance
真实模型评估的稳定性分层与回归判定

为真实模型 Eval 增量补齐稳定性分层、单边 Fisher 与路径触发 PR 工作流。
支持 case 可选元数据 stability: incubating | credible（未声明时默认等价 credible，保证现有全部实验配置与单测 100% 向后兼容）。当 case 显式标为 incubating 时：仍照常执行并完整记录在报告 incubating 统计中，但不贡献 regressions / blockers / promotionEligible 阻断；baseline-floor 冻结题永远受保护。
导出单边 Fisher 精确检验，并在总通过率下降且 p < 0.05 时作为附加回归条件；保留既有 Wilson 区间与 5% 点估计不放宽。
每晚 3 trial 离散得分（0/33/66/100）。同一锁定模型连续 7 晚 3/3 = 100% 方可晋升 credible。非 floor 题须满足最近一晚 ≥ 2/3 且近 6 晚总体 ≥ 80% 才允许贡献 regressions，否则进 uncertain。不得把这道过滤套到冻结底线或 critical 题。
对指定 case 关闭重试连跑 N 次，输出离散分布与通过率，不写入 known-flaky.json，支持 simulation 离线诊断。
按路径触发 PR 工作流：非 fork 且配置凭据时以 merge-base 为 baseline 跑对照，输出到外部目录。仅 regression（基线全过且候选退化）判败，blocker（基线自身不完美）不误拦 PR。
严禁下调默认门禁（30 题、3 次重复、5% 非劣、5% 类目跌落）。严禁让 simulation 或 starter 12 题获得晋升资格。

## eval-paired-throughput
成对会话能力评估去栅栏与有界高并发加速

优化 scripts/agent-eval 成对评估调度与并发上限，使 session-regression（30 题 × 3 次）与 session-capability（13 题 × 3 次）双套件实机配对评估可在 300 秒 closeout 门禁预算内完整跑通，同时严格保持全部题目、重复次数、默认门禁阈值、进程隔离与同题 AB/BA 交错顺序不变。

## execution-log-analysis
执行日志能查出问题并指到具体调用

帮我看看现在的agent的执行日志是否记录完成，我想要构建一套基于日志分析agent行为，发现问题，自己去排查问题，解决问题，提升整体能力的方案，分多个agent去帮我检查，如果没有就分多个agent去快速补全

## experimental-settings
设置里的实验特性菜单

用户刚得知 Jev 评估藏在「设置 → 集成与可观测 → 显示高级」里，说这样太深了。要求：把这些高级配置单独抽一个配置菜单，名字叫「实验特性」。

先读设置信息架构：apps/web-console 的 nav（lib/nav.ts）、设置分类 sections/settings/categories/*.tsx、advanced 默认隐藏的机制、doc/UI_REDESIGN.md 里和设置相关的部分。弄清现在哪些条目被标成 advanced、入口在侧栏还是设置内部。

要做成：
1. 有一个一眼能看到的配置菜单，文案是「实验特性」（英文 Experimental）。不要再要求先打开「显示高级」才能看见这些配置。
2. 现在被 advanced 收起来的设置项（含 Jev 评估，以及同一套 advanced 机制里的其它高级项）挪进这个菜单。原位置不要留空壳重复入口。若「显示高级」只是为了露出这些项，挪走后这个开关也不要再挡路；如果它还控制别的东西，只把实验项移走，其余行为保持。
3. 菜单放在现有设置导航里，作为和「模型」「集成与可观测」同级、默认可见的一项（hash 路由跟现有 #/settings/... 一致）。不要新造一套与 Lab 导航无关的页面，也不要只在搜索里才能找到。
4. 文案走 i18n，zh 与 en 同一套 key。不要硬编码中英文。不要新增 RAW_AGENT_*。
5. 只搬入口和分组，不要改这些配置的保存、字段和生效逻辑。

后续：实验特性里每一项都要能一眼看出开/关，并且有自己的开关。每一项一行：名称、一句它做什么、一个开关。关：这项不生效（Jev 就是不调用，等同关闭档）。开：这项生效，它自己的配置出现在这一项下面（Jev 的地址、Key、档位仍用现有保存逻辑）。已有关闭/精简/标准这类档位的，菜单上的开关是总闸：关=不调用；开=使用该项里保存的档位，若保存的档位本身是关闭，打开开关时落到该项原来的默认启用档（Jev 用标准）。持久化走现有 Lab 配置，不要新增 RAW_AGENT_*。上面第 5 条「不改生效逻辑」由这一条代替。

## external-agent-bots
Bot 级外部 Agent 通信

那就先把前两项补齐：Bot 级入站授权和路由，以及统一的外部 Agent 连接与派工工具，配置走 Lab UI。按项目规范实现、测试、review，通过后提交 PR 并合并。

## external-agent-task-handoff
外部 Agent 任务交接

我想要这个部署的服务可以被任意的agent通信、调用传递任务，比如把grok bot里的bot的任务都交接过来，这个可以做到吗？

## fake-ip-settings-wiring
Fake-IP 策略与网页搜索设置接线

修复 QA 发现的问题：有效配置要能看出实验室里已经保存的代理 Fake-IP 策略；只改这项策略时，不能把环境里已经配好的网页搜索悄悄关掉，搜索地址输入框也不能还显示旧地址；Bot 工具允许名单的端到端检查要能打开现在的权限和工具面板；环境变量覆盖 Fake-IP 策略时，设置页要显示实际生效的策略，保存后也不能说已经按面板立即生效；有效配置里这条说明要有中文和英文。

## feed-reading-anchor-boundary
对话侧栏调整保留实际阅读位置

按你分析的优先级，把这七个问题完整修掉，补齐跨状态、跨执行入口和跨用户的回归测试，再审查一遍整个链路，没问题就提交 PR 合并。

## file-multiimage-session-memory
文件上传、多图、会话与跨会话记忆

事项 1：文件上传、多图、Session 与记忆端到端打通与验证

## file-tool-boundaries
文件工具路径与符号链接边界

加固文件工具路径与 symlink 边界并补完整 P0-5 边界测试矩阵。
修复悬空 symlink 写逃逸漏洞：当目标本身（或其中间段）是指向不存在目标的悬空 symlink 时，解析链接目标并递归校验目标真实路径也在允许的 workspace root 内，逃出则拒绝。
敏感目录拦截除字面路径外，对已存在路径（或其已存在父前缀 + symlink 目标）也检查真实路径，防止通过 symlink 绕过 ~/.ssh、~/.aws、/etc 等敏感目录。
文件名搜索要滤掉敏感路径、敏感文件名（.env / .env.* 非模板、id_rsa、credentials），以及解析后逃出 workspace root 的 symlink 结果。模板 .env.example 仍允许。
对 read_file、write_file、edit_file、grep_files、glob_files 统一覆盖：../ 路径穿越、绝对路径越界、文件或目录 symlink 指向根外、悬空 symlink 指向根外时写入必须拒绝且不得在根外落盘、symlink 指向假 HOME .ssh、空文件与含 NUL / 非 UTF-8 二进制的边界行为、工作区内 .env / id_rsa 拒绝或过滤。

## fold-visible-history
折叠历史保留用户问题

Under the token budget, do NOT hard-slice history to MAX_VISIBLE_MESSAGES (24).
Count cap must not drop the latest user message.
Always keep the original system prompt and the latest user message.
When a cut is required, cut only on a closed tool wave (assistant tool_calls plus
matching tool results). Never leave a leading orphan tool message whose assistant
tool_calls was dropped.
If a prefix must be dropped because the token budget is exceeded, use the existing
autoCompact summary path; if summary fails, fall back to pin-user + closed-wave,
never the old blind slice.

## ftue-wave1-onboarding-and-modals
新用户首次体验第一批修复（模型首配、首屏演示与核心弹窗）

分三批按顺序全修完。第一批是见效最快的首屏与配模型修复（Claude 地址、首页按钮样式与演示提醒、发送图标、两个弹窗固定底栏、清掉串台文字）。

## ftue-wave2-workspace-races-mobile
新用户首次体验第二批修复（工作区入口、竞态漏洞、手机端布局与审批群聊反馈）

分三批按顺序全修完。第二批修核心交互卡点（Bot 页也能选工作目录、4 个消息/状态竞态漏洞、审批预览与重试反馈、建群直达与手机端 390px 排版）。

## ftue-wave3-settings-emptystates-copy
新用户首次体验第三批修复（设置页精简、配色统一、空白页引导与文案去黑话）

分三批按顺序全修完。第三批打磨设置页、配色统一、空白页引导、记忆与复盘体验，以及全站中文人话化。

## full-workbench-boot-and-group-rail
Full 工作台启动无误报空态与群聊隐藏右侧 Bot 信息栏

别用额外的端口的了，就用我本地部署的localhost:23000的服务，来做核心功能自动化回归，配合skydive，来看看核心功能，来发现问题和解决问题

## functional-group-disclosure
Bot 侧栏功能分组折叠与展开

加一个群组折叠、展开的功能

## gateway-im-security
IM 网关入站安全（验签、去重、白名单、Bot 路由）

实现 P0 网关修复：(1) 飞书消息事件必须校验 token/签名（不止 URL 验证），伪造事件（如 header.token=WRONG）返回 401/403；
(2) 飞书事件按 event_id 去重并立即 ack，agent 异步执行，飞书重试不能导致重复执行；
(3) 网关 sender 白名单；企微 bridge 必须配置 secret。配置走 Lab UI / 持久化设置（daemon_control KV / PATCH settings），不新增环境变量。
若成本低，网关路由支持 botId，让 IM 对话落到 Bot 的 canonical 会话（P1）。

## github-webhook-replay
GitHub 事件不能靠换投递号重放

Fix: a GitHub webhook must not run a second routine just by changing X-Github-Delivery while reusing a valid body signature. Include the delivery id in the signed material or reject reuse of a delivery id, and reject stale deliveries (a few minutes, same idea as Slack/email). Do not weaken Slack/email. No new env vars. Acceptance-first, user asked to fix now, tests first (replay with a new delivery id must not enqueue). Open a PR and merge if relevant checks are green. Do not publish npm. Do not edit compact, software egress, precheck, or the web console.

## global-debug-visibility
全局调试信息开关

这种内部机制的内容，全局加一个调试开关，开启才展示，不开启就关闭，这个开关默认关闭，这个开关配置存到到库里，下面的目标与进展也是一样的的处理逻辑

## global-default-model-clarity
全局默认模型配置与群聊模型来源可见

群聊里没有模型选择，都是用的什么模型？是bot里配置的？感觉有点混乱，可以加一个配置，设置全局默认模型，从已有列表里选择

## global-default-model-row-align
全局默认模型行左右对齐

这个左右都没对齐

## grok-local-history
Lab 只读查看本机 Grok Bot 会话

可以，直接实现吧。在 Lab 的会话列表里加一个「Grok Bot（本机）」来源，点开就能按原顺序只读查看聊天记录。

## hide-approval-continue
聊天不展示审批自动合成的续跑用户消息

审批后系统合成的 user 消息「Approval for <tool> was approved|rejected. Continue.」
仍送给模型，但聊天 UI（历史与即时）不展示。

## hide-dev-overlays
本地页面不展示开发浮层

我想要本地web页面不显示这个next的调试工具，还有右边的4Issue也不要展示，怎么搞

## history-startup-contention
后台调度期间打开历史会话

现在我看刚才启动网页，拉取历史会话的时间还是特别长，帮我排查下原因，看看是否可以进一步提升，甚至可以加本地部署的其他中间件来提升这个性能，深度研究下，另外告诉我现在的日志记录是否完整

## idle-bot-goal-scheduler
空闲 Bot 的目标历史不阻塞 Lab

是不是还额外触发了一个竞态的问题？我看现在经常无法打开网页？
本机 Lab 首页白屏或打不开

## jev-model-settings
在模型设置中配置 Jev 评估

这个开启了也没办法配置了，这个应该放到模型配置里吧？

## knowledge-library-dirs
本地资料目录进入知识库并可检索

把本地目录（他持续收集资料的文档库）加进现有知识库，让对话里的 agent 真能检索到，并且目录更新后索引跟上，形成闭环。
1. Lab「知识与记忆」里可以添加、移除本地目录。用这台电脑的文件夹选择对话框挑选，可以添加多个，不要手填路径。持久化到现有配置（daemon KV / 知识库或 ingestion 设置 API）。禁止新增 RAW_AGENT_*，禁止把私人路径写进仓库。
2. 目录文档进入现有索引。对话里的 agent 能检索到。若现在检索工具存在但模型用不上，把它接到对话回路。
3. 目录里文件新增、修改、删除后索引跟上（监听或保存后刷新，不要求改 .env 或重启）。删掉的文件不再被检索到。
4. 跳过 .env、id_rsa、credentials 以及已有 isBlockedPath。只索引用户明确添加的目录。
5. 文案 i18n，zh 与 en 同一套 key。不要新开导航。
本次改为：这里要能打开他电脑上的路径选择器来选文件夹，不要手动输入；而且可以添加多个路径。
1. 点按钮打开本机文件夹选择对话框（macOS 用 daemon 调系统选择文件夹，返回绝对路径）。浏览器的 input webkitdirectory 拿不到 daemon 能索引的绝对路径，不要用它冒充。这是本机 Lab，对话框必须出现在用户这台电脑上。无图形界面或用户取消时，给出 i18n 错误/取消，不要写进列表。
2. 可以添加多个目录。每选一次追加一个，不要覆盖已有。列表里能逐个移除。重复路径不要加两次。空列表仍有现在的空状态。
3. 去掉手填路径作为主路径。不要留一个必填文本框。选择后沿用现有保存和索引（立即索引、文件变动监听）。
4. 文案走 i18n，zh 与 en 同一套 key。不要新增 RAW_AGENT_*。不要把用户私人路径写进仓库。
5. 选择器 API 只给已登录的本机 Lab 用，不要变成远程替别人弹窗或读任意路径的漏洞。只索引选中的目录，继续跳过密钥文件。
用户看着本地资料目录列表说「没对齐」。每一行同一高度。路径靠左，从同一条左缘开始；「移除」固定在右侧同一列，两行的按钮左缘/右缘对齐，不要跟着路径长短乱跑。路径和「移除」在行内垂直居中。路径过长时单行省略，不要把按钮挤到下一行或撑歪行高。列表本身和上方「选择文件夹」按钮、卡片内容区左右对齐，不要单独缩进或凸出。

## langfuse-delivery-health
Langfuse 实际上报状态与超时

那你分多个Agent修复一下问题

## lcu-app-grant
桌面操作应用授权：全自动免审批，批准一次后同会话记住

Super Bot 全自动（permissionMode=bypass）会话里反复弹「Allow Computer Use to use "Voice Memos"?」，
批准后同一应用的下一个动作又再申请。全自动下不该再弹；需要审批时一次批准后同会话同应用不再申请。

## lcu-chat-startup
普通聊天和 Bot 消息复用已发现的桌面能力

那你优化一下，另外看看另一个问题，是否可以提升bot和普通会话的启动速度，现在感觉还是有点慢

## lcu-computer-use
本机 LCU 桌面操作接入

那你去接一下

## lean-default-skills
精简默认技能并保留按需发现

按刚才的建议把默认的 skill 精简一下，重复的合并，其他的保留搜索加载入口，bot 自己创建的 skill 不要动

## library-icloud-config
iCloud 知识库目录可以保存，不存在的目录要说明找不到

知识库里配置了 iCloud 中的 Obsidian 目录，用户说是 mac-knowlodge，一保存就直接报错。用户认为就是这次配置把服务搞挂的。

## library-index-keeps-serving
资料目录很多时保存和健康检查仍然能返回

服务挂了。知识库里配置了 iCloud 里的 Obsidian 目录，一保存就直接报错，服务也不再应答。
保存一个文件很多的资料目录后，保存要先返回；索引还在进行时，健康检查仍然能返回。索引做完后，这些文档要能检索到。
填了一个并不存在的目录名时，要说明找不到文件夹，不要说成不允许访问。真实存在、且不是密钥位置的文件夹可以保存。

## library-index-yield
保存知识库目录不堵住访问

保存知识库目录后，设置接口马上返回。索引在后台继续，不能挡住 /api/health。
进程刚开始听端口时也不能先把整库扫完。
扫描在文件之间把事件循环让出去。禁止在调用栈上同步读完整棵大目录。
跳过 .obsidian 元数据目录。能不下载就认出来的 iCloud 占位文件不要 readFileSync 把它们拉下来；认不出来就跳过该文件并继续，不要让一次读卡住后面的请求。
现有 5000 文件 / 深度 24 的上限保持。小目录的现有索引测试必须继续通过：内容仍会进 library scope，删掉的目录仍会清掉索引。
不要新增 RAW_AGENT_* 或任何功能开关环境变量。

## lite-minimal-console
极简控制台默认首页与配置共享

给项目前端界面加一个新的页面体系，老的保留，新建一套（全部重建），用极简风格来使用，
配置也尽量少，可以去当前复杂模式里去配置，2套页面配置复用，新的页面风格要求极简，
只保留核心功能即可。

## lite-sidebar-loading-empty
Lite 侧边栏首屏加载期间不闪烁空态提示

别用额外的端口的了，就用我本地部署的localhost:23000的服务，来做核心功能自动化回归，配合skydive，来看看核心功能，来发现问题和解决问题

## literal-tool-identifiers
保留完整查询标识符并以成功读取作为保存依据

排查修复下这个问题

## live-bot-quality
真实 Bot 任务评估与版本准入

那就直接落地这套真实模型任务评估和新旧版本对照门禁，先把这次 P0 问题和常见任务做成评估集，用当前配置的 Grok 模型跑一轮基线，做好测试和 review 后提交合并。

## live-console-perf-and-ux
本地真实控制台性能瘦身与加载空态/布局修复

基于本地部署 localhost:23000 真实数据与 Skydive 桌面实机回归发现的核心问题做系统修复：
1. 极简模式与默认 Bot/流式接口避免拉取或泄漏兆字节级内部运行日志；
2. Bot 详情技能页避免每 5 秒重复拉取全量技能正文，改用摘要 + 变更缓存 + 展开正文按需加载，同时智能体列表支持未变更缓存复用；
3. 修复极简模式首屏加载前误闪「未配置可用模型」、完整版切换 Bot 与群聊时历史返回前误闪「暂无消息 / 还没有消息」；
4. 修复 Bot 详情页签换行、右侧窄信息栏页签截断、极简模型菜单长名换行、暗色对比度与飞书配置中英混杂文案。

## local-source-unlock
本机只读命令在批准后能真正执行（来源范围审批匹配、审批卡、已保存 direct 不再 Auto-review）

Bot 读本机数据（如语音备忘录）时，bash 输出带 «external» 标记会让会话进入「已暴露」状态，
之后的有副作用工具需要已保存来源范围或对这次精确调用的批准。现状三处缺陷让批准永远无效：
1) Auto-review 审批卡存的是去掉 requestSmartModeApproval 等升级标志的参数，来源范围检查却拿原始参数比对，批准后 1 秒仍 source_scope_denied；
2) 来源范围拒绝时不出审批卡，提示「approve this exact call」却没有可批准的东西；
3) Lab 已保存隔离方式 direct 时，模型显式写 isolation:"direct" 仍被 Auto-review 当高危拦截，与「保存 direct 不再为这一项单独审批」矛盾。

## login-mandatory-skill
捆绑 login 强制技能可加载并解锁登录面

Repo ships skills/login (SKILL.md + sibling Manifest). load_skill(login)
unlocks collect_credentials / vault_get; without load they stay fail-closed.
Skill body states Vault → Secure Form (vaultEntryId/entryId) → Secure Form
hand-fill → handoff; no plaintext to model; separate from browser vault_fill.

## long-session-compact
长会话能真正做摘要而不是只丢历史

长会话大量 compact_skipped reason=context_budget，真正的 compact 很少，
fold_budget_drop 把历史硬切到大约 8 条。应让自动摘要在长会话或历史已经超过
发送上限时发生，而不是每轮都记 context_budget。不要改 loop_settings，
也不要降低普通会话原来的 token 压缩阈值。

## loop-guard-model-switch
重复检测默认只约束弱模型

另外，我觉得 agent 的重复判断是不是过于严格了，我经常使用着，他就说多个工具重复，然后把 agent-loop 断开了，看看是否可以放松一点，还有使用查看文件的限制，好像也过于强了，你要么加个开关，我觉得目前重复检测可以只针对弱的模型，这样我可以通过开关来控制，同时放开强模型的能力

## loop-native-media
SDK 原生多模态文件理解

那就把 agent-loop 原生调用全模态模型解析图片、音频、视频文件的能力补齐，同步更新 SDK skill 和测试，审查通过后提交并合并。

## loop-prefix-cache
稳定前缀和技能目录不在每轮重做

长会话每轮都重做 skill_catalog、system_prompt、prepare_view、memory_appendix，
pinnedTokens 经常到 15k–21k，把约 26k 的请求预算吃掉大半。
输入没变时不要重做稳定前缀和技能目录；任务模式要收窄列进提示词的技能，
避免固定前缀占满请求预算。不要改 loop_settings。

## low-interference-onboarding-goals
仅向新用户展示首次引导并隐藏少量目标面板

这个不要每个bot第一次创建都搞一个，判定是新用户才加这个，如果不是就不要搞这个了
没有目标或者少于2个目标的时候，目标与进展可以不展示，减少干扰

## mac-retina-text-readability
Mac Retina 屏幕文字可读性优化

主要是文字偏小、发灰，你帮我优化一下 Mac Retina 屏幕上的文字显示效果，先按项目要求写验收标准。

## macos-app-control
macOS 应用控制（外层宿主）

User decision: macOS “App A wants to control App B” (Apple Events / Automation TCC, the Grok Bot → Cursor dialog) should live in the OUTER host and be injected as tools. Do NOT put osascript, Accessibility, or Apple Events inside packages/agent-loop. The loop may only see tool names and results. Existing LCU (lcu_js / lcu_js_reset, requires a local lcu binary and signed ChatGPT app) stays as-is.

Add a sibling outer-layer capability in packages/core (computer-use or a small app-control module):

- Default OFF. Persist in daemon_control KV (same style as computer_use_settings). Lab settings toggle, i18n zh+en. No new RAW_AGENT_* env.
- Model-visible tools are narrow and fixed, not arbitrary AppleScript. Suggested: activate a named app, type text into the front app, send a keystroke (small allowlist: return, tab, escape, arrows, cmd-c/v). The host fills a fixed osascript template. Reject any tool argument that looks like raw script, do shell script, or a URL scheme.
- macOS only. On Linux/Windows the tool returns a clear unavailable error and does not spawn.
- First use will cause the normal macOS TCC dialog; do not try to pre-grant or bypass it. Lab approval still required before the host runs the osascript (same spirit as LCU: approve this action, not a permanent silent grant).
- Spawn via sanitizeSpawnEnv with a minimal env. No network.
- agent-loop: at most add the tool names to an allowlist constant if that is the existing pattern for host-implemented tools (see how lcu_js is named). Do not import node or osascript from the SDK. If you touch SKILL.md, one sentence: app control is a host tool, not in the portable loop.

## magpie-cache-monitor
监控本机 Lab 的实际模型缓存命中率

再看下 Magpie 和本机 Lab 的日志，对比下优化前后的实际缓存命中率，也把命中率加到监控里，持续下降时能及时提醒我。

## mandatory-skill-gate
高危面必须先加载对应技能

Shopping, login, outbound-send, payment, and site-playbooks tools fail closed
unless this session has successfully load_skill'd the matching skill (or a
loaded skill Manifest declares that name in requiredSkills). Ungated tools
are unchanged. After the skill is loaded, the tool still goes through
Auto-review and any active Manifest allowTools ceiling (and URL refuse for
browser_navigate).

## memory-components-upgrade
Agent 记忆组件全面升级（FTS 原始检索、Daydream 纠错、增量 Wiki、紧凑索引与学习闭环）

https://www.anthropic.com/research/components-of-agent-memory ， 这个文章对我的记忆模块有什么启发吗？现在ppeng-agent-core的记忆模块是内置的，还是已经外置了？
/swarm ，直接把发现的问题都做了

## memory-deletion-suppression
删除记忆后阻止自动写回

先按你建议的顺序推进第一批：记忆删除抑制、严格预检、定时任务故障治理。按仓库的验收优先流程，先写验收标准给我确认。

## memory-read-source-unavailable
读不到的记忆来源一轮只说明一次

memory_read SOURCE_UNAVAILABLE must be surfaced once and not retried for the same source in that turn. Do not search logs. Do not weaken security denials.

## message-body-search
按消息正文搜索可见会话

已登录用户可以按消息正文搜索自己能看到的会话。GET /api/search/messages?q=&limit=
返回命中列表。摘录是命中处的短片段，不是整段消息。空白查询返回空列表，不扫描全表。
limit 默认 20，最大 50。不返回其他用户或不可见会话的消息。只出现在标题或 Bot 名字里、
正文没有的词不算命中。Bot 名字搜索保持不变。

## message-search-ui
对话页搜索消息正文

对话页有独立于「搜索 Bot」的正文搜索。输入非空关键词后请求
GET /api/search/messages，展示会话标题、摘录和时间。点击结果打开对应会话。
输入为空时不发请求。接口失败或没有命中时显示明确状态，不编造结果。

## micro-compact-stub-wording
微压缩占位只说明工具输出被省略

In packages/agent-loop only, change the micro-compact tool-result stub
(formatToolResultStub / microCompactMessages, session/tool-result-stub.ts and
session/micro-compact.ts) so the placeholder does NOT say the user context or
"output dropped from context" in a way the model tells the user the conversation
was compressed. The stub should say the earlier tool output was omitted to save
space, and keep tool name / ids if those are already there. Do not change
fold-budget.ts, kernel.ts, or prepare-view.ts (another worker owns the 24-message
slice).

## mobile-chat-density
窄屏对话区优先展示聊天记录

竖屏对话页被固定区占满，中间聊天记录只剩一条窄带：
1. 顶栏「会话列表」
2. Bot 信息条（头像/权限/详情/目标历史/空闲·全自动/费用·token/Trace）
3. 大块「目标 待核对」卡片
4. 底部「目标与进展」折叠条 + 输入框 + 主导航（Bot/对话/…）
窄屏（≤760px，已有 apps/web-console/styles/mobile.css）优先展示对话内容。固定区默认更矮/折叠/可展开；桌面宽屏尽量保持现状。不改业务逻辑、不降功能可达性。
建议改动方向（可自研更好方案）
- apps/web-console/styles/mobile.css、PlayPanel.tsx、BotFace.tsx、shell/*、相关 css
- 手机默认：BotFace/目标卡收成一行摘要；「目标与进展」默认收起；减少 sticky 堆叠高度
- 对话 feed 用 flex:1; min-height:0 吃掉剩余视口

## mobile-console
控制台移动端布局

当前项目的移动端适配完全不行，帮我设计、优化一下移动端的展示

## model-fallback
备用模型自动切换

主模型的上游临时故障时，对话能自动换到用户事先排好顺序的备用模型继续完成，
而不是直接报错；鉴权这类不是临时性的错误不应被掩盖。

## model-retry-progress
临时模型故障延长退避并展示重试进度

那就把这块改一下，临时模型报错别这么快就停，延长重试退避，界面显示重试进度。先按验收优先写标准给我确认。

## model-sandbox-isolation
命令隔离由对话里的 Agent 自己选

而且沙箱的隔离方式，应该是都提供，让模型自己选的啊，而不是都要人去设置，这个理解成本太高了吧？

## multi-os-narrow-contract
多操作系统窄合约

新增多 OS 窄合约工作流并同步过时测试/变异/浸泡/CI 文档。
窄合约可以手动启动，每天夜间也会启动。拉取请求只有改到沙箱、工作区、存储、mini 装配或临时目录辅助时才启动。
矩阵同时跑 macOS 15（arm64）与 Ubuntu 24.04 ARM，一边失败不取消另一边。Node 版本读仓库钉住的版本。
两台机器都强制操作系统沙箱真的生效，并跑沙箱端到端、文件工具边界、审批矩阵、进程组回收，以及 mini 不静态依赖 Node 内置模块的检查，留下 JUnit。
文档要写上已经核实的现行事实：变异测试已是发布必需门禁并按 11 片并行；GitHub 短时性能检查的四项 p95 都是 8000 毫秒，并注明会话泄漏浸泡；测试与 CI 说明记录沙箱执法、审批矩阵、文件边界、SSE/A2UI 金样、上游回放闸门、上下文归一化快照、手动去抖、夜间浸泡、拉取请求成对评估、多 OS 窄合约和裸 spawn 门禁。

## multi-page-live-session
多个网页同时看到流式结果和页面状态

如果有多个网页同时访问，现在会网页里不更新了，这个要能支持多个网页同时显示流式结果和页面状态的更新

## multimodal-chat-flow
对话流多模态（图片优化、音视频双轨补齐、Gemini 原生与上下文缓存管理）

当前 agent-loop 针对对话流中，如果包含图片、音频、视频，是怎么处理的？对话框是否支持接入类似的内容在对话流中去使用？如果不支持要支持一下，可以参考下各个coding-agent的开源库的做法，比如gemini-cli、codex、grok-build他们github都有开源库，看看是优化还是补齐这个能力，用herdr-flow，多用cursor-agent和grok-cli
1、P0 + P1；2、并存，认可；3、适配一下，用herdr-flow；另外还有个问题，这个加入之后，针对他们在上下文的管理以及缓存的方案，有调研和设计清楚吗？

## necessary-tool-injection
只把当前任务需要的工具定义交给模型

减少无效工具注入，只注入必要的工具

## night-runtime-reliability
夜间运行可靠性修复

最新一版很多问题：
1、输出死循环次数增多
2、经常定时任务不回复
3、实时对话流输出有重复，又消失
你好好查一下今天晚上的运行日志，看看还有什么问题，深度挖掘一下，然后解决一下

## no-windows-desktop-pack
不再打 Windows 桌面安装包

修隔离测试，如果windows不能用，就不要打windows包了

## normal-session-request-budget
普通会话请求不超过窗口的 20%

User decided: normal sessions must keep the final model request at or below 20% of the model context window. Bot canonical sessions stay on the existing 50% / 85% compression. Do not change bot thresholds.

Implement for normal (non-canonical-bot) sessions:
- Measure the request that will actually be sent: system + tool schemas + messages, divided by the resolved context window (default 131072). Cap is 20% (about 26214 tokens when the window is 131072).
- Apply after micro-compact, before the adapter call. Under the cap: send as-is.
- Over the cap: drop older closed tool waves first (tool_call stays paired with tool_result). Keep the leading system prompt and the latest user message (memory appendix on that message stays).
- If still over, summarize the dropped prefix with the existing compact path. If summary fails, do not fall back to a blind 24-slice.
- If the pinned pieces alone exceed 20%, stop dropping, send the turn, and record a trace that it is over budget. Never delete the latest user question to hit the number.
- No new RAW_AGENT_* env. A constant or existing daemon_control/Lab setting defaulting to 0.2 is fine. Do not add a visible settings toggle unless one already exists for compact.

## npm-auto-publish
公开 npm 包自动发布

增加自动 npm 发布的 GitHub Action，对照 hyper-vibe-kanban。能在仓库里做完的都做完，并列出必须由维护者自己完成的事（npm 登录、trusted publisher、secrets、第一次手动发布）。只发布已经公开的包。不要在这次改动里自己改版本号或真的执行 npm publish。

## ops-console
运维页：系统健康总览与轨迹浏览

控制台「运维」区要清晰：健康状况一眼可见；会话轨迹（trace / trajectory）容易浏览与筛选；
自愈状态看得懂；有效配置可读。减少噪音，渐进披露（默认摘要，需要时再展开细节）。
Evolution 从产品可达路径拿掉：不显示入口，也不自动运行。

## ops-session-trace-repair
运维会话轨迹能定位没看过的对话

上一轮结论是：运维会话轨迹不够。用户说「那你就去补上啊」。补的是下面这 5 项「缺了会修不了」，不要顺手做「有了更好」里的模型调试日志页面、toolCallId 耗时、会话列表父会话标记，除非为了这 5 项必须碰到。

1. tool_end 写上工具参数和失败正文。现在只有工具名和 ok。失败时要能看到命令/参数和报错（stdout/stderr/异常里真正的错误）。成功时参数也要在，结果正文过长就沿用会话消息已有的头尾保留、中间省略（约 12 万字那套），不要整段无限写入。
2. 轨迹里要有用户话和助手正文。空转、截断要能看到复读了什么、断在哪一句。不要把整份 prompt 或系统提示倒进去。只记本轮用户可见的用户消息和助手输出。过长同样头尾保留。
3. spawn_subagent / 会创建子会话的工具，在轨迹里记下子会话 id，能对上另一场轨迹。goal 续跑、concurrent-bot-work、botGoalWorker 若已有子会话，也要能从父轨迹找到子会话 id。
4. 运维页面不要只拿最后 500 条。读取上限已是 5000，页面要用上，避免 134 轮这种场次把开头静默丢掉、统计变小。若 5000 仍不够，不要静默截断：页面上要能看出「还有更早的记录没显示」。不要为此新增 RAW_AGENT_*。
5. 目标没达成要能看出来：goal_eval.met=false 计入出错/可筛选，并带上目标原文（或标题）和拿去评判时的那句 reason。reason 仍是「goal not met」时，至少让人知道目标是哪一句。

密钥沿用现有 result redaction，写成 [REDACTED:名字]，不要把 .env / token 原样写进 events.jsonl。
用户可见的新文案走 i18n，zh/en 同步。禁止新增 RAW_AGENT_*。

## outbound-draft-edit-identity
外发草稿可编辑预览，并显示将以哪个身份发送（Draft → Confirm → Send 之上）

P1-B（接在 #307 之上）：用户在批准发送之前，可以修改待发草稿的预览文字，并清楚看到这条消息会以哪个身份发出。
仍然必须由人确认才发送，不新增任何静默发送路径。不新增环境变量。

## outbound-send-mandatory-skill
捆绑 outbound-send 强制技能可加载并解锁外发面

Repo ships skills/outbound-send (SKILL.md + sibling Manifest). load_skill(outbound-send)
unlocks schedule_social_post; without load it stays fail-closed. Skill body forces
Draft → Confirm → Send; may remind style sampling; NEVER send without confirmation.

## outbound-style-sample-hint
外发前建议先采样同渠道近期消息，只提示语气，不改已编正文

r4-6（接在 #326 之上，只做选项 A）：外发前可选采样同渠道近期消息 → 提示语气；不自动改写用户已编正文。
在批准并发送之前，给出不阻断的提示，建议先采样该渠道最近几条消息，好让草稿更贴近用户在这个渠道里的口气。
提示只是建议：不阻止批准并发送，不自动改写草稿正文，不把风格提示词写进正文，也不把样例摘要附进草稿。
点开后最多给用户看几条同渠道近期消息供扫一眼，仍然绝不改写正文。不新增静默发送路径，不新增环境变量。

## outer-skin-picker
外层外观设置可选中

外层的主题设置的按钮坏了，选择没反应。

## page-revisions
Page revision history (list / get / restore)

Append-only Page revision archive so edits are recoverable via DurablePagePort,
assistant tools, daemon admin HTTP, and a minimal Lab Knowledge Pages history
list. Align capability with Grok EditCanvas history — NOT a canvas/grok UI clone.

## page-share-html
Public library page share HTML (read-only)

Implement the smallest correct cut for r5-7 public library-level Page read-only share HTML.
pageSharePath(shareId) is /pages/${shareId}. Humans opening that path must read title + body
as sanitized HTML without login. After rotate/delete, old shareId returns 404. No edit/delete/
rotate controls. No canvas / grok visual clone; keep a plain document.

## page-tools
助手可调用的库级页面工具

Add assistant-callable library Page tools wired to DurablePagePort so the agent loop can create/list/get/edit durable Pages — product bar = Grok WriteCanvas/ListCanvases capability parity for tools. Do NOT clone Grok/canvas visual UI.

Tools:
1. list_pages — summaries only (id, title, revision, sharePath/shareId; NO body)
2. get_page — by id (optional shareId) → full page incl. markdown
3. write_page — create(title, markdown) → { id, revision, sharePath }; reject empty title
4. edit_page — update(id, title?, markdown?) → monotonic revision; share path stable across edits

## payment-mandatory-skill
捆绑 payment 强制技能可加载并解锁支付面

Repo ships skills/payment (SKILL.md + sibling Manifest). load_skill(payment)
unlocks secure_form/vault_fill when touching cardNumber/CVV/card; without load
they stay fail-closed. Secrets NEVER enter the model; separate from login Secure Form.

## pg18-v44-bootstrap
PostgreSQL 空库引导与检索回填不破坏数据

Fresh PostgreSQL bootstrap fails. Both pg-migrate and the PG18 CI suite request capability verification before migration 000 creates the required extensions. A read-only probe of the frozen migrator confirmed that an empty extension catalog causes it to exit before acquiring a migration connection.
The v44 backfill reads rows before taking its write lock. A concurrent rewrite can commit newer parts_json and FTS text, then have its index overwritten by the stale batch. An in-memory SQLite reproduction found the updated text in the message payload, no FTS match, and zero pending rows to repair on retry.
The backfill performs a full FTS scan for every indexed message because it deletes by the UNINDEXED message_id column. SQLite confirmed the scan in its query plan. The CLI also loads every indexed parts_json payload into memory before applying any batch, so --batch-size does not bound peak memory.
The default SQLite dry run opens a writable store and applies pending migrations before checking --apply. It changes the schema of an existing v43 database and can create a database at a missing path.

## pm2-service
用 PM2 启动并管理服务

帮我加 ecosystem 配置和 pm2:start 脚本，然后用pm2启动和管理

## pnpm-migration
全仓库迁移至 pnpm 并完成回归

那就整体迁移到pnpm，做好回归

## pr152-approval-followups
Consistent approval decisions and cancelled parked work

Implement these 4 small follow-ups in this repo worktree. Do not commit or push, no env-var flags, do not deploy or restart anything.
Make the permissionMode approval path use latest-record-wins consistently with the hook path (createdAt ordering), preserving existing test expectations where they encode intended behavior; add a test where a later approval after a rejection is honored.
Cache latestMatchingApproval once per wave the way sessionApprovals is.
Assert that cancelling a parked session also rejects the pending approval record.
Add a comment noting that the createdAt >= string compare relies on ISO 8601 lexicographic ordering.
Run the packages/agent-loop tests and build, plus packages/core bot-work test. Report per item.

## prd-catalog-concurrent-idempotency
PRD 目录生成并发幂等且不制造误报脏文件

修复 quick-gate 与并行单测同时运行 prd-catalog.test.mjs 和 prd-trace.test.mjs 时，build-catalog.mjs 无条件截断覆写未变化的 doc/prd/* 文件导致 git status 偶发报 stale（M doc/prd/core-cases.md / trace.json）的竞态缺陷。

## prd-test-trace
产品需求与测试对照

按这个做对照表、核心用例和命令

## product-prd
产品需求目录

我想要在readme之外，构建一套产品的prd体系，一个是现有的功能的说明，一个是开发了具体哪些feature，还有未来待开发的功能的特性，然后还有一个这个项目使用的skill也要同步的配套更新，分多个agent去完成这几件事情

## prompt-builder-cache-bounds
提示构建器按会话缓存有上限

修复 PromptBuilder 4 个按会话缓存 Map 无上限内存泄漏：长驻 RawAgentRuntime 下 sessionSkillCache、stablePrefixCache、assembledBySession、routingBySession 永不淘汰，每删除一个会话永久滞留约 182 KB 堆内存。缓存容量必须有上限，最近使用的会话保持命中，最久未使用的会话被驱逐，并且可以显式释放单个会话的全部缓存项。提示文本、stable prefix 哈希与既有缓存命中语义保持不变。

## prompt-write-receipt-no-redundant-lookup
写入工具已返回成功回执时不引导多余回查

收紧系统提示中关于持久化后验证的措辞：保留「找到输入或预告下一步不算任务完成」以及对文件、代码或外部状态变更的终态核对要求，
但明确写入工具已返回明确成功回执时，不再引导模型仅为了形式验证再多调一次只读查询工具，避免浪费轮次并消除能力评测中的多余工具调用预算误伤；
同步递增 STABLE_SYSTEM_VERSION 以便 trace 区分提示版本。

## question-context
按问题选取群聊与共享背景

那把这两个问题修一下：群聊和共享背景按当前问题的相关性带入，来源清单只附加一次。修完用这次请求验证一下。

## quiet-goal-results
目标结果不再默认要求人工核对

还有个问题，这个目标列表，老是让我审批、审批，要审批和核对什么？如果非必要就去掉类似的询问的功能

## rail-foot-menu
侧栏底部收成悬停菜单

你在仓库 /Users/penglei/developer/self-test-grounding/ppeng-agent-core。用户指着左侧栏底部 div.lab-rail__foot（组件 Rail），里面现在铺开了「配置模型」、语言「中文 / English」，附图里同一块还有几个图标。他说这几个放到一个 hover 菜单里，不要搞这么大的占位。

要做成：
- 默认底部只留一个小触发按钮，不要把配置模型和语言选择铺成大块。
- 鼠标悬停（以及键盘聚焦，避免只能用鼠标）时展开菜单，里面仍是原来的「配置模型」、语言切换，以及这个 foot 里现有的其它按钮。点「配置模型」和切换语言的行为不变。
- 菜单不要撑高侧栏。移开鼠标和焦点后收起。
- 文案继续走 i18n，不要硬编码新的中英文。语言按钮仍显示语言自称（中文 / English）。
- 不要改模型配置页本身，不要新增环境变量。

## rail-foot-theme
侧栏底部主题按钮能切换

点击左下角的theme点击还是没动静

## rail-settings-icon
侧栏设置入口使用设置图标

用户点了左侧栏的设置入口，要求这里用设置按钮/设置图标，不要现在这个太阳。
#nav-settings 显示设置图标（齿轮或项目里已有的 settings 图标），不要太阳。
太阳如果是主题切换，它应该留在自己的控件上，不要占设置入口。
折叠侧栏只显示图标时，设置入口必须是设置图标。展开后的文字「设置」保持 i18n，不要硬编码新的中英文。

## realtime-agent-v2
升级全双工实时语音为双脑 RealtimeAgent（上下文统一、按需检索与工具热挂载、异步目标编排、审批与全双工传输）

在现有全双工实时语音（realtime-voice V1）基础上，补齐完整的 RealtimeAgent 能力：
1) 双向聊天记录与统一 Bot 大脑（旁路零阻塞用户 STT、统一大脑上下文编译器、记忆/历史/附件/产物/工具/技能按需搜索与热挂载、上传音视频摘要投影）；
2) 混合双脑异步编排（快脑负责全双工口语与毫秒级查证，5 个高杠杆元工具将重活持久化受理给现有 BotGoalService 与完整主大脑，Goal SSE 驱动 Lab/Lite「目标与进展」实时刷新，发言权仲裁队列按优先级主动开口汇报，HITL 审批接入现有 approvals 表与 ApprovalBanner）；
3) 打断轮次隔离、防爆音播放、零依赖二进制 WebSocket 传输（含宽限重连与 HTTP/SSE 降级）与防幽灵通话全局浮条及双向多模态对话流融合。

## realtime-voice
接入全双工实时音频模型（OpenAI Realtime GA / fish-realtime）

我自己部署了一个实时音频模型，我想要给当前部署的服务接入，你看看怎么进去，另外音色，我想要用audio-book、koto里预设的那个女生的音色。fish-realtime 是一个兼容 OpenAI Realtime GA 版 WebSocket 协议的全双工语音服务（GET /health 与 ws:///v1/realtime），支持 24 kHz PCM 或 8 kHz G.711、静音持续推流、插话打断与函数工具调用。

## reasoning-replay-separation
历史思考不冒充已发布正文

那把那 15 条已经落库的短段复述也深挖一下，查清是模型复读还是流式拼接的问题，有问题继续修，补回归测试并上线验证。

## recap-content-only
回顾有内容才展示

如果没有回顾，就不要展示，只加一个主动回顾的按钮就行了，另外回顾逻辑给我说一下

## recap-next-action
回顾之后推荐下一步行动

还有个问题，在recap的后续，其实可以把之前自动建议下一步行动的那个功能串联上，让模型给出下一步的的行动建议推荐

## recap-request-lifecycle
主动回顾正常生成与取消

这个点击也是失败的，查一下问题，我点了主动回顾，也返回这次没有回顾成

## refresh-keeps-agent-run
刷新页面不终止正在进行的对话

刷新页面，按道理不应该把 agent 终止的，怎么刚才我刷新页面，就说 agent 终止了，这个也要处理一下。

## registered-machine-desktop-agent
Desktop agent long-connect for personal registered machines (non-SSH)

Personal registered machines can connect via a long-lived desktop agent attachment
(DesktopAgentHub + createDesktopAgentBackend), without Factory SSH and without
requiring an sshAlias. When an agent is attached, list/shell/read/copy work through
the agent handlers. Composite backend prefers the agent over the SSH Host-alias
backend. Offline / detached machines fail closed.
A desktop agent in another process can keep that same attachment over the daemon's
HTTP/SSE channel: opening the event stream marks the machine connected, shell/read/copy
are delivered as events on that stream, and posting a matching reply completes the op.
Closing the stream or an explicit detach marks the machine disconnected and fails any
in-flight op. This path never uses Factory SSH.

## registered-machine-live-backend
Live SSH backend for personal registered machines (not Factory SSH)

Personal registered machines work end-to-end: register (with an ssh alias) -> list ->
shell/read/copy. Transport is the user's own ssh client config (BatchMode, strict host
keys) driven by a RegisteredMachineBackend that is separate from FactoryTransport.
Offline, unregistered, or alias-less machines fail closed. Remote ops need approval.

## registered-machine-phone-local
Phone registered machines via device-local tools (non-SSH, read-only default)

Personal registered machines of kind phone show up on list_machines with their
deviceLocalTools. Connectivity is a DeviceLocalHub attachment, not createSsh and
not Factory SSH. The r5-1 slice is read-only: read_file / backend read dispatches
to the phone handler and never spawns ssh. Shell and copy stay closed
(device_local_readonly) unless the attachment opts in AND device_shell / device_copy
is available. Detach and sensitive paths fail closed. Factory settings stay untouched.
A phone in another process can keep that same DeviceLocalHub attachment over the
daemon HTTP/SSE channel (its own device-local stream, not the desktop-agent stream).
Opening the stream marks the phone connected. list_machines and read are delivered
on that stream and complete from a matching reply. Shell and copy stay gated the
same way as an in-process attach: no opt-in yields device_local_readonly, and a
tool that is not available yields device_local_tool_unavailable. Sensitive paths
are refused. Closing the stream or an explicit detach marks the phone disconnected
and fails any in-flight op. This path never uses Factory SSH.

## remotevm-no-host-downgrade
microVM 命令不会悄悄改在宿主机上跑

Fill gaps so enforcement is fail-closed (no silent host downgrade for high-risk tools; no skill tools/paths/network beyond Manifest; untrusted tool/web content cannot induce cwd/eval escape).

## remove-needs-confirm
列表里的移除需要再确认一次

会话或 Bot 行上的移除按钮第一次点击不删除，变成确认，再点一次才删除

## reply-hover-ended-at
悬停 Bot 回复时显示结束时间

这里hover的时候，不仅显示引用，再补一个会话的时间，用yyyy-mm-dd  hh:mm:ss 格式，展示这个会话结束的时间就可以

## request-context-events
连续工具调用期间的来源和时间

可以，那就开发一版，做好回退的方案，避免降低Agent的能力（你就改动范围先做好要测试验证的功能点，然后做好开发的前后版本的对比）

## request-metric-follows-turn
已发送请求指标随所选轮变化

这里要跟着下面拖动的会话轮数显示对应轮的请求token啊

## responses-session-phase-cache
Responses 连续工具轮次的阶段状态与前缀缓存

现在这个项目走的是magpie的代理服务，我看现在的缓存命中率很低，帮我从magpie的日志和当前服务的日志来分析下原因，以及看看是否可以优化

## risk-advisory-ui
对话里的运行策略提醒

这种是什么？为什么会有这个提醒？算警告？给他先加个ui，然后分析下他警告的是否合理，我看这个最近挺频繁的

## room-budgets-default-off
群预算默认关闭，预算停下时写完的回复照常出现

发现的问题都查一下和解决，群预算也都默认关闭

## room-debate-mode
群聊辩论回复方式

用户想让群里的几只 bot 就一个课题自动进行多轮讨论和辩论。设计好了就做。
用户在群里选「辩论」方式并发出课题后，参与的 bot 自动按顺序多轮交替发言，后发言者能看到前面所有发言，
最后由裁判给出总结裁决，全程显示在现有群聊界面里，用户可以随时停止。
可配置项至少包括：辩论轮数、参与者及其发言顺序、每位参与者的立场（如正方 / 反方，允许自定义文字）、
裁判由谁担任（可以没有裁判）。给出合理默认值，让用户不配置也能直接开辩。
长发言不能让对手只看到截断版。总发言数有上限，现有的费用和工具调用上限继续生效，用户暂停或停止能立刻中止辩论，
进程重启后回合不会重复发言或卡死。其他回复方式的行为保持不变。

## room-task-collaboration
群聊临时负责人任务协作模式

按你说的方向改吧，先把目标的两套状态和展示统一起来，完成或失败的保留历史但别一直挂底部，再把重复调用检测改成看有没有实际进展。Jev我已经恢复了，不用管了。群聊组织模式，可以按你说的再新增一种模式，我对比看看执行效果。

分多个agent去推进

## rotate-page-share
Rotate library page share links without deleting content

Implement the smallest correct cut for r5-6 rotate_page_share (store rotate share_id + DurablePagePort.rotateShare + admin POST /api/library/pages/:id/rotate-share + tool rotate_page_share; old share 404; page+body kept; pick and test revision policy).
Run focused unit + acceptance tests for rotate_page_share (rotate keeps page+body; old share 404; new share works; missing id fails cleanly; revision policy asserted; admin POST rotate-share; public share read-only) with nice and low concurrency.

## runtime-diagnostics-skill
Agent Home 故障排查技能

针对当前项目使用的数据以及记录的trace，生成一个skill，用来指导各种Agent来怎么排查和分析问题，定位原因、修复问题使用

## runtime-gap-closures
事件密钥、内置工具名、发布脚本环境、只读 MCP、HTTP 来源与幂等并发

Fix all of these:
3. Event/routine secretEnv must reject operator tokens the same way software connections reject RAW_AGENT_AUTH_TOKEN and RAW_AGENT_HUMAN_RELEASE_SECRET.
4. Reserved builtin tool names must include the remaining builtins that can still be shadowed, at least vision_analyze, plus any other builtin name that filterForSession would hide. Do not allow a connection to remove another session's builtin.
5. scripts/bot-release/http-soak.mjs and history-benchmark.mjs git/ps spawns must use sanitizeSpawnEnv (or an explicit minimal env), matching soak.mjs.
10. Honor McpExecutor.readOnly: read-only MCP calls must not be stuck in the write/unknown retry ban.
11. HTTP tool results must not be fenced as source mcp.
12. Concurrent duplicate idempotency keys must return the existing invocation, not throw a unique-constraint error.
No new env vars. Acceptance-first, user asked to fix now, tests first. One PR. Merge when relevant checks are green. Do not publish npm. Do not edit email HMAC, browser navigation, bot compact thresholds, or web-console bot panels.

## sanctum-skin
圣所外观可切换且不覆盖原主题

加个主题切换能力，能动态切换，免得我怕你搞烂了，然后就可以分多个Agent去先搞一版，我看看效果

## sandbox-enforcement-hardening
系统沙箱在工作区覆盖密钥目录时仍然拦住秘密，容器隔离不会悄悄直接执行

修复 Seatbelt 规则顺序与 container 降级并补真沙箱 E2E 与 stderr 分类。
在后匹配覆盖语义下，必须先放行工作区，后拒绝敏感目录与网络，确保即使工作区就是用户主目录或覆盖敏感目录，敏感目录仍被拒绝。
当隔离方式是尚未提供的容器时，永不静默降级为直接执行；未实现一律拒绝执行，防止调用方绕过工具门后命令仍然跑起来。
使用假的用户主目录种入 .ssh、.aws、.gnupg、.kube、.docker 五处秘密后，标准输出和标准错误都不含秘密字节，不能只看退出码非零。
工作区与假主目录重叠时，在 macOS 系统沙箱下仍然读不到 .ssh 里的秘密。
工作区内指向该秘密的符号链接，以及嵌套子进程去读它，都读不到秘密，写探测不会落盘。
未允许网络时，连不上本机回环服务，响应体不出现，并用固定退出码区分；允许网络时可以连上。
沙箱失败文本能区分为路径被拒、网络被拒、超时、隔离不可用，或未知。

## saved-sandbox-mode-constrains-shell
已保存的隔离方式约束 shell

1、SSH 被沙箱拦住了，这个我不是设置了沙箱用模式吗？为什么还会走沙箱的shell的模式？

## scheduler-db-lock
调度写目标时不再因数据库锁失败

[daemon] scheduler loop failed Error: database is locked
at MiscStore.setDaemonControl
at mutateGoalSnapshot
at BotGoalService.recover
at tickBotGoals
at RawAgentRuntime.runScheduler

## schema-upgrade-safety
数据库升级不丢数据

升级到新版本后，旧版本留下的数据库能自动升级并继续使用，会话、记忆等数据一条不丢。

## semantic-tool-repeat-guard
共享内核与核心运行时的语义工具重复检测、防僵尸熔断与深层序列化加固

修复 packages/agent-loop（@mage-ai-lab/agent-loop）与 packages/core 中工具重复检测误判/漏判、旧失败僵尸闩、随机归档句柄击穿防重、告警晚一轮、ReasoningSpinWatchdog 死代码、max-host shell-policy 自计当前波与参数撞车、深层嵌套 JSON 栈溢出崩溃、持久续跑失忆、Teams 把熔断当成功以及静默 ok:true 失败等 P0/P1 问题。

## settings-categories
设置页「行为 / 安全 / 工具 / 集成」分类易用化

配置太多不好用。行为、安全与沙箱、工具与技能、集成与可观测这几类设置要按意图分组，
用大白话写清每一项是干什么的并显示默认值，危险或专家级选项收进「高级」，
保存 / 重置 / 未保存提示的交互要统一，并且都能被搜索到。

## settings-models-onboarding
设置：模型向导、首次引导、搜索与保存状态

让配置真正可用：模型配置做成简单的向导流程（选服务商、填 key、选模型、测试连接），
有合理默认值，高级选项放在开关后面；设置搜索要好用，保存/未保存状态要清楚；
没配置模型时给首次引导提示；登录页要精致；并增加网关/IM 设置卡片（飞书/企业微信的
token、encryptKey、secret、发送者白名单、botId），密钥永不回显。

## shell-output-untrusted-fence
命令输出作为不可信内容围栏后再给模型

r3-7：bash / bg_run / work_evidence 的命令 stdout/stderr 与网页、MCP、IM 一样用 fenceExternalContent 包裹，模型不得把命令输出当成指令。

## shopping-mandatory-skill
捆绑 shopping 强制技能可加载并解锁购物面

Repo ships skills/shopping (SKILL.md + sibling Manifest). load_skill(shopping)
unlocks vault_fill / checkout-marked browser_click|browser_type; without load
they stay fail-closed. Skill body: read then dispatch; no plaintext; no Grok/Canvas
commerce UI clone; separate from login Secure Form track.

## sidebar-unified-menu
统一群聊和分组菜单

群聊的也按bot的加一个菜单，用类似的菜单
这个列表里很多功能都是重复的，看看哪些可以聚合，哪些可以放到一个统一入口，哪些可以放到更深的菜单里，让这个列表更清爽

## sidechat
对话和 Bot 的原文批注与跨会话侧聊

我想要开发一个功能，叫sidechat的能力，主要针对场景是模型返回的内容里有一部分，或者有一些词，是我不理解的，但是又不想新开一轮会话来影响我看当前轮返回的内容，这个可以在右侧有一个专门管理类似的会话的列表，可以多个会话，可以新增一个当前bot或者session流里的裂变的UI，你理解我要做一个什么样的东西吗？有点类似论文或者文档的批注的能力，针对某一个内容的扩写，以后又可以看到当时在这个地方的扩展思考，这样我觉得挺方便学习使用的
你把跨会话查找也补到视觉稿里，用两个会话举个例子，我想实际点一下，看看从当前批注找到以前的讨论、再回到原文的体验。
对话和bot都要有这个能力，这是这么设计的吧？

## sidechat-concurrency
侧聊凝练和删除期间保持用户的最新操作

重新review下，看看这些问题是否真实存在，如果确实有问题，分多个agent去解决问题，提交合并

## sidechat-delete
删除会话中的侧聊批注

会话中的侧聊批注，要能够删除

## sidechat-learning
侧聊的掌握、一句话批注和引用回主线

你参考下 open-chrome-ai针对侧聊新增的哪些能力，都补齐一下，那边的产品功能推进的更多点，你可以参考下

## simplify-hotpath-and-cleanup
热路径暗雷修复、假功能清理与配置瘦身

修复审计发现的热路径性能泄漏与配置 Bug，物理清理确认无用的纯转发壳与假功能（social-schedule、deepresearch 等），并收敛 .env 与默认领域包装配，确保核心 Agent 能力不降级。

## single-host-bot-completion
单机 Bot 工作收尾与默认入口

那就按你说的干，把需要补齐的补齐，太长期的可以先不做，短期也是单机部署

## skin-mode-adapt
非经典外观适配深浅色

除了经典主题，其他主题都没有适配深色、浅色的切换。

## slack-events-inbound
Slack Events 入站按线程唤醒例行任务

Slack Events 的用户消息要能进入 Agent 的会话，并按频道和线程区分。
监听 slack/message 的例行任务要被这条消息唤醒，而且知道消息落在哪个线程。
签名不对、过期、机器人自己的消息、以及同一条事件的重试都不能再跑一遍。
不新增环境变量；飞书入站保持原样；回复仍然先草稿，不直接发到 Slack。

## software-egress-reserved-tools
软件出站地址与内置工具名

Fix two issues only:
1. Software HTTP egress must block 100.64.0.0/10 (and otherwise match the repo's existing isPrivateOrReservedIp, including cloud metadata such as 100.100.100.200). Read-only calls must not be a way around that block.
2. A bot/software connection must not shadow builtin tools for other sessions. Expand the reserved names so at least grep_files, browser_screenshot, history_search, history_read, memory_read, message_agent, and cron_* cannot be taken. Binding a reserved name is rejected.

## stage-a-im-context-kb-bridge
阶段 A：统一 IM、上下文图 v0.3 与企业知识库提案闭环

Finalize Stage A integration in ppeng-agent-core on top of the merged core IM fabric, Context Graph v0.3 client, EAKB Knowledge PR bridge, and Feishu anti-echo hardening. Re-export all new modules from packages/core/src/index.ts, author acceptance/stage-a-im-context-kb-bridge.yaml, wire apps/daemon HTTP routes + access policies, and prove the end-to-end closed loop with tests.

## stage-a-p0-flywheel
阶段 A+ P0 自治飞轮：真实 Bot 接入 IM/BBS、结贴自动蒸馏与实时 SSE 推流

先冲P0，没问题，再冲P1，用herdr-flow

## stage-a-web-console-ui
阶段 A 三系统闭环 Web 控制台界面（IM / 上下文图 v0.3 / 企业知识库提案）

给这套闭环加 Web 控制台前端界面、实机跑一下完整三系统配置，然后告诉我下一阶段推进什么，用herdr-flow

## startup-invariants-compact
启动时校验压缩策略、稳定前缀与重复守卫

Feature (minimal mergeable slice OK): Startup invariants for compact + stable prefix + repeatGuard (align with Grok改造 / ppeng-side concepts similar to ain #297; implement on ppeng only).

Context: compact settings in apps/daemon/src/routes/compact.ts + core compact settings helpers; stablePrefix / stablePrefixHash in packages/core/src/model/prompt-builder.ts and turn/kernel.ts (doc/PROMPT_CACHE.md); repeatGuard in packages/agent-loop/src/recovery/repeat-guard.ts and loop_settings (default weak).

Required outcomes:
1) On daemon/runtime startup (or first loop assembly), assert/normalize invariants:
   - compact settings parse to a valid effective policy (keep_recent/after_any_assistant/after_text_assistant) with sane keepRecent bounds; persisted UI settings preferred over defaults; no new RAW_AGENT_* switches.
   - stable prefix builder produces a non-empty identity+repo stable segment; stablePrefixHash is computed consistently for turn_start diagnostics.
   - repeatGuard resolves to weak|all|off (default weak) from loop_settings before the first tool round; invalid values fall back safely.
2) Fail closed or log+repair clearly if invariants are violated; do not silently run with undefined compact/prefix/guard state.
3) Unit tests for startup/invariant helpers (core and/or agent-loop). Keep slice small and mergeable.
4) No ain work. Avoid colliding #302-305. No force-push. Protect main.
5) Author magele758; every commit trailer Machine: 4090. Final acceptance by lei pending.

## stream-live-status
生成中的速度与正在做什么

[Image #1]  我想要在他生成的时候知道他在干嘛怎么办？加个交互，让我知道他的速度和在干嘛，另外这里的三个 ... 可以加点动效，免得太静态了

## stream-text-once
流式输出时助手文字只出现一次

你在仓库 /Users/penglei/developer/self-test-grounding/ppeng-agent-core 里排查并修复：对话流式输出时，经常出现重复的消息。直接改代码并跑相关测试。不要 commit，不要 push，不要重启 daemon。

现象：用户跟 bot 聊天，流式输出过程中，同一段助手文字会重复出现。不是偶发整页刷新，是流式过程中经常重复。

已知客户端拼接（先读再改，行号可能已变）：
- apps/web-console/components/usePlayChat.ts 里 applySseModelText：event===model 且 type===text_delta 时，把 p.text 追加到最后一个 text segment 的 raw。如果最后一个不是 text，就新开一段。reasoning_delta 同样追加。
- 同文件有 stream_reset：回滚到 turnCheckpoint。如果服务端先发了一段全文，又发 stream_reset 再发一遍，或 text_delta 里装的是累计全文而不是增量，界面就会重复。
- 不要假设只有这一处。也查：SSE 重连后把已播过的 delta 再播一遍；乐观消息和会话快照各渲染一次；同一 message id 插进列表两次；daemon 把 model delta 转发了两次。

要求：
1. 先定位重复是「delta 实际是累计全文」「同一 delta 发了两次」还是「同一条已完成消息又被列表渲染一次」。用代码路径说明，不要只猜。可以看 apps/daemon 的 SSE 转发和 packages/agent-loop 或 packages/core 里发出 text_delta 的地方。
2. 修到流式过程中同一段文字只出现一次。已完成的历史消息也不会因为快照再贴一遍正在流的内容。
3. 按仓库规则：先写 acceptance/<kebab-id>.yaml（status: approved）和带 [AC:<feature-id>#<criterion-id>] 的失败测试，再实现。只跑你改到的 node:test 文件。
4. 不要顺手改预算、回顾、子任务、启动 trace。工作区里已有这些未提交改动，保留它们，不要回滚，也不要在那些文件上再改，除非重复 bug 的根就在其中一个文件里。那样的话在 /tmp/omp-stream-dup/result.txt 里写明为什么必须改它。

跑完把：根因（文件和机制）、改了哪些文件、测试命令和退出码，写入 /tmp/omp-stream-dup/result.txt。

## subagent-delegation
委派子任务的上下文隔离、权限收敛与重启未知态

When a bot (or any agent) spawns a subagent/delegate task: the child must start without the parent's transcript (summary back only, which you likely already do — keep it), and the child must NOT be given tools that write memory, send outbound IM, create cron/routines, or ask the user to clarify. If the process restarts, an in-flight subagent must be marked unknown, not replayed as success (side effects may have happened). Add heartbeat/timeouts only if a hook already exists; do not build a new supervisor. Acceptance-first, user pre-authorized, tests first. Open a non-draft PR. Do not merge. Do not edit gateway, compression, or approval expiry.

## supervisor-pm2-cluster
PM2 集群模式启动监督进程

别用额外的端口的了，就用我本地部署的localhost:23000的服务，来做核心功能自动化回归，配合skydive，来看看核心功能，来发现问题和解决问题

## system-context-cards
会话摘要与 Jev 提示卡片

这种给他加个ui吧，这种裸的太丑了
这种goal的，给他加个ui吧
这种jev的也加个ui吧

## system-message-ui
统一聊天系统消息展示

顺便把聊天里其他这种裸的系统消息也检查一遍，统一加上合适的 UI，长内容默认折叠，原始详情保留，别漏了。

## test-isolation-process-groups
测试目录隔离与临时服务进程组回收

消除 7 个 cwd 测试污染、黑盒进程组强杀与注入变量三方对账。
实施隔离与回收修复：会写状态目录的核心测试并行时不得污染仓库工作目录；
集成检查与回归检查拉起的临时服务在结束、失败或取消时连同其子进程一起退出；
临时服务的输出只保留有界尾部；核心沙箱、脚本启动器与进化流程三处的注入变量黑名单必须一致。
不修改 scripts/spawn-utils.mjs 与 package.json。

## thinking-effort
思考力度

现在这个有没有thinking Effect level的控制？没有就规划一下，加一个

## trace-stream-retention
恢复路径消息身份与长句复读保护

那你分多个Agent修复一下问题

## trajectory-handoff-explicit
Explicit trajectory handoff enablement, tool intersection, and role pin

Trajectory handoff stays off unless the session explicitly enables it.
Explicit close is persisted and is not reopened by defaults. Tool execution
uses one permission intersection. An invalid role model falls back only to
the pinned session model, then fails closed. Plan publish is conditional.

## turn-end-actions
完整回复结束后才在末尾显示操作

对话流里，引用、时间、收藏是 hover 之后出现在消息顶部的。操作别扭。
改成：这三个操作跟到每次完整会话的末尾，不要再悬在顶部。
不要给每个流式分段都加。一段完整返回结束之后，只加一次。
正在流式输出、还没结束的片段不要出现这排操作。
完整的一条回复结束才出现，位置在该条末尾。
只动这排操作的出现时机和位置。不要改对话数据、不要改收藏本身的存储逻辑、不要顺手改别的界面。

## turn-stats-end-time
对话轮次统计显示结束时间

我不是要求在这个地方，显示这个会话的结束时间吗？这里还没加上

## unattended-approval-expiry
无人值守审批超时拒绝

For approvals raised by a bot routine, cron, or other unattended wake (not a human sitting in the Lab chat): if nobody answers within 10 minutes, expire the approval as DENY, do not run the tool. Human-present chat approvals keep current behavior. Record the expire reason on the approval. No new env vars; 10 minutes can be a named constant. Surface the state in existing approval inbox if cheap, with i18n zh+en.

## unattended-stream-observation
后台运行保持流式观察与复读保护

再查一下上线后的真实运行日志，看看死循环、定时任务不回复、流式输出重复又消失这几个问题有没有复发，有问题继续排查修复。

## unified-bot-goal-lifecycle
统一 Bot 目标生命周期与归档展示

按你说的方向改吧，先把目标的两套状态和展示统一起来，完成或失败的保留历史但别一直挂底部，再把重复调用检测改成看有没有实际进展。Jev我已经恢复了，不用管了。群聊组织模式，可以按你说的再新增一种模式，我对比看看执行效果。
分多个agent去推进

## unlimited-bot-rounds
Bot 对话轮和执行轮默认不限

怎么bot还有max_turn的限制，我是要无限轮的，你去掉类似的限制或者开关默认关闭，我要无限轮对话和执行轮的

## unlimited-execution-steps
默认不限单次执行步数

那就这个配置可以保留，直接改成默认无上限轮数限制，你刚改功能名字的事儿也可以，去做吧

## unlimited-file-multiturn-extract
大文件无大小限制流式上传与多轮按需内容提取

我觉得文件这块可以改进一下处理方案，不要限制文件大小，你存个开头，多轮如果也想要能针对这个文档做内容提取呢？用 herdr-flow研究一下，也可以搜搜一些比较出名的开源的Agent他们的处理方案，先定好开发方案，我看看
Q1: 核心主干 + 搜索与大表加速（Phase 1 + Phase 2）
Q2: 顺手支持文字版 PDF 按页读开头和翻页

## unowned-legacy-bot
无主旧 Bot 不被打开时认领

Fix: the first openBot on a canonical session that has no userId must not rewrite that bot into the installer principal in a way that lets any logged-in user open their own forever-chat with that bot's tool allowlist. Keep existing owned bots unchanged. Prefer: unowned legacy bots stay unowned until an explicit claim, and another user cannot spawn a personal canonical chat from that allowlist. No new env vars.

## untrusted-cwd-default-deny
不可信内容不能带出工作目录或执行动态代码

Fill gaps so enforcement is fail-closed (no silent host downgrade for high-risk tools; no skill tools/paths/network beyond Manifest; untrusted tool/web content cannot induce cwd/eval escape).

## upstream-replay-gates-faults
上游回放的逐帧闸门与故障脚本

升级 upstream-replay 支持 chunkGate 与故障预设并新增会话装配器。
参考 tmp/testing-audit/llm-mock-fault-streaming.md，实施 P0-2 / P0-3 / P1-1 / P1-2（在现有 upstream-replay.ts 上增量升级，绝不引入 wiremock/msw，绝不破坏 agent-loop mini 零 Node 静态依赖！）。
回放要能按帧停住下一段，并在连接关掉或客户端中止时不再挂死。
要能一次声明连续多次的限流（含 Retry-After）、写到一半掐断的流、没有收尾标记就结束的流，以及不断重复同一段文字的流。
记下的请求要能读出系统提示、提供给模型的工具名，以及最后一条用户文字；聊天、responses、anthropic 三种请求体都适用。
会话流到一半被取消时，后半段不得写进对话。
主模型连续限流并要求等待、重试耗尽后应改走备模型，用户看到备模型的回答。
上游不停重复同一小段文字时，这一轮应被循环防护停掉，而不是把整段重复当成正常回答。

## upstream-resilience
上游模型异常时的稳健性

上游模型服务出各种状况（输出被截断、连接中断、限流、卡住不动）时，
用户看到的是准确的结果或明确的错误，不会把半截回答当成完整回答，也不会看到重复的文字。

## web-console-component-coverage
Web 控制台组件测试能记到真实画面覆盖

打通 Web Console TSX 真实 source map 测试加载器并接入 V8/CRAP 覆盖归因。
修复 Web Console 组件测试因 ts.transpileModule + new Function 导致 V8 覆盖恒 0% 的黑洞。
共享 React/i18n/CSS stub，迁移典型组件测试，并用协议样例渲染 A2UI 卡片。
覆盖率要能映回原来的组件源文件且大于 0。绝不新增依赖，绝不下调 CRAP 阈值，也绝不豁免 0% 覆盖棘轮。

## whole-reply-hover
同一条 Bot 回复共享悬停操作

hover到模型返回的内容，现在会显示 “会话时间” “纠错转评测” 和 “引用” 这个要针对模型的一次完整的返回段落去触发，不要一行行的去触发

## worktree-workspace-build
集成工作树独立构建

修复 QA 发现的问题：
Verification command failed
