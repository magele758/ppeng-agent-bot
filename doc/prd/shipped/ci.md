<!-- 本文件由 scripts/prd/build-catalog.mjs 生成，不要手改。改验收规格或技能说明后重新运行该脚本。 -->

## ci-action-reliability
Actions 长短验证可靠性

去修复一下这个项目的Action，看看怎么改造合适，现在长任务一直失败，短任务好像也没完全卡住bug

## ci-audit-p1-p2
CI audit P1/P2 release gate hardening

Remaining CI P1/P2 items from the earlier ppeng-agent-core audit: retry-pass must not be silently green; acceptance status downgrade/removal must fail the gate; CRAP baseline relaxations and apps/web-console must be covered; only an explicit approve counts as approval; trustProxy=false ignores X-Forwarded-For (test); recursive test:unit discovery; no slack for zero-coverage CRAP entries; TLA sanity check in test:formal; mutation/real-model smoke/Harness/compaction A/B failures feed the Main release gate (missing secrets may skip); pinned bot-release evidence items.

## ci-changed-tests-flake-guard
新增或改动单元测试的快速门禁重复压测防抖守卫

在 scripts/ci/quick-gate.mjs 中接入新增或改动单元测试文件的重复压测守卫（scripts/ci/changed-tests-flake-guard.mjs），对本次变更触及的快速单元测试文件自动连续执行多轮（默认 3 轮，受时间与文件上限约束），在合入 main 前暴露异步竞态、环境污染或偶发抖动；未改动测试文件时零开销跳过。
discovery 模式在预算装不下后续文件的完整重复次数时，只保留已经能跑满重复次数的文件，不把未开跑的文件当成失败；显式指定文件时，预算用尽仍有已选文件没跑完则失败。

## ci-fast-and-bihourly-gates
两分钟快速门禁与每两小时完整验证

按这个办，改标准和门禁。
日常提交继续走 2 分钟快速门禁，并加上改动函数的复杂度检查和核心单测。
全量检查仍不放进每次提交。代码合入主分支后立刻跑与两小时定时相同的完整验证，定时任务保留。
主分支最新完整验证失败时暂停再合并；这个分支自己已经完整验证通过时可以合并，避免修复被挡住。

## ci-flake-timeout-deflake
单测超时、flake 预算与手动去抖

补全 Node 单测超时、修复 flake-guard 与 gate-health 并新增 deflake.yml。
为 Node 测试运行器加上限超时：核心单测默认 120 秒且可覆盖；失败重跑在命令尚未带超时标记时，单元通道注入 120 秒、形式化通道注入 600 秒。
修复预算耗尽时仍报成功的漏洞：若预算耗尽导致仍有已选中文件未完成全部重复次数，必须失败，除非显式允许部分预算。
新增显式目标文件模式与统计输出（每文件通过数、失败数、首败率、耗时），支持大预算、不重试、连续跑完。
门禁健康同时识别旧 flaky 制品与现行分片验证制品里的 flaky 报告，按触发事件和 3 个必需检查汇总，并区分无制品/缺失与真实 0 flaky。
新增手动去抖工作流：runner 可选 node、vitest、playwright，指定测试目标，重复次数默认 10；严格禁用重试、不止于首败、按轮隔离临时目录、汇总每轮通过率与首败率并上传报告。

## ci-gate-10x-speedup
GitHub Actions 门禁 10 倍提速（零弱化）

看看当前项目的github的门禁，我想要缩短时间到十分之一，怎么优化，用herdr-flow去处理

## ci-gate-formal-sharding
Formal 闭集两路分片与 hardline 四路变异韧性

Support closed multi-shard formal lane in lpt-shard, validation-lane, validation-artifacts, retry-failed-tests + acceptance spec.
Push free GitHub-hosted 4-vCPU Full validation from ~10m down to ~5–5.5m and PR release gate (Formal only) from ~7.5–10m down to ~4.5m with zero weakened gates: (1) closed 2-way LPT formal sharding + unified formal-verify reusing same-run verification evidence, (2) warm schemata jitter resilience + zero-contention classic fallback timeout + fresh-isolate Pass-2 probe + diagnostic summary for command-hardline, (3) 4-shard command-hardline matrix (max-parallel: 4, peak concurrent jobs <= 20) and strict workflow policy tests.

## ci-gate-tier2-10x
GitHub Actions 门禁一二档全量冲刺 10 倍提速（零弱化）

用 herdr-flow 完成第一档与第二档零弱化门禁加速，目标在纯免费 GitHub-hosted 4-vCPU（峰值并发 <= 20）下把 Full validation 从 7m47s–9m41s 压到 ~3m30s–4m30s（相对原 35m53s 达 ~8x–10x），并把 PR CI 核心单测从 4m35s 压到 ~2m00s：
(1) Formal 拆分 concurrency 变异探测（AC-13）至独立测试文件并将 Formal 扩为 4 路闭集 LPT 分片，保持每片 --test-concurrency=1；
(2) 抽离可复用 formal-verify.yml，使 release-gate 中 formal-verify 与 CRAP / Acceptance 并行，Main release gate 闭环依赖 formal 与 formal-verify；
(3) Unit 扩为 5 路 LPT 分片并按实测重新校准 KNOWN_SLOW_MS，Mutation 提至 max-parallel: 6 并按 LPT 排序（峰值并发 5+4+5+6=20 <= 20）；
(4) sdk 上传 workspace-dist 供 CRAP 与 formal-verify 复用，严格受 validation-artifacts 字节级 SHA-256 绑定；
(5) 并行化 mutation-schemata 三模块等价检查并拆分 soak/load 故障注入用例至独立文件，保留延迟用例隔离且零断言弱化；
(6) PR CI 的 core-unit 支持 --shard k/N 两路并行，并保留同名聚合门禁 "Core unit tests" 兼容分支保护。

## ci-http-fixture-timing
共享持续集成 HTTP 夹具计时

云端的Action又报错了，去排查修复一下问题

## ci-parallel-validation
完整验证职责并行与覆盖率产物复用

按这个方案继续推进，保持验证范围和阈值不变，把单测、Formal、SDK拆开并行，CRAP复用覆盖率产物，Quick保持2分钟以内。先把这次调整的验收标准写出来给我确认。

## ci-partition-and-env-sealing
SDK 清单、单元测试入口与临时环境密封

修复 SDK 清单漏计、统一 test:unit 入口与超时、加固临时 daemon HOME 密封与 Formal 分片事件。
集中修复全部 formal-watched 测试/CI 基础设施缺口（F6/F7 + P0-1/P0-4/P0-9/P1-9）。

## ci-quick-gate-checkout-resilience
快速门禁按需浅检出对比基线且取消时不误报缺产物

修复 GitHub Actions 快速门禁（Quick gate）在两分钟硬时限下因全量检出（fetch-depth: 0 且拉取全部标签）在网络抖动时超时取消，
以及作业在主校验尚未运行前被取消仍执行 Preserve quick result 导致误报缺少 test-results/quick-gate.json 的问题；
改为浅检出禁拉标签并配合 ensure-diff-base.mjs 按需补齐对比基线提交（支持瞬时拉取重试），且仅在主校验实际执行后上传结果。

## ci-review-drift-signal
评审指纹不一致时不要再报一次结果缺失

分多个agent去彻底解决这几个问题

## ci-temp-child-v8-coverage-isolation
Full validation coverage isolation for temporary fixtures

Fix Full validation shard 1/5 flake in pnpm-dev-start.test.mjs via temp-dir NODE_V8_COVERAGE isolation

## ci-zero-coverage-complexity
零覆盖画面仍能通过复杂度门禁

分多个agent去彻底解决这几个问题
