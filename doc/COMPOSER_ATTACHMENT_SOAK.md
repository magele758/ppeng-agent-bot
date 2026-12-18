# 消息框附件与 HTTP soak 验证调整

验收标准：`acceptance/composer-drop-retirement-soak-isolation.yaml`。

2026-10 退役时，三处输入框都忽略拖放。2026-11 的 chat-file-originals 重新启用普通对话与单 Bot 的本地文件拖放。目录、文字及群聊仍沿用退役后的行为。
普通对话和单 Bot 对话使用加号选择文件、图片或附件地址；群聊不新增附件入口。
历史文件和文件夹上下文仍保留，服务端上下文传递、会话隔离、inbox 编辑及消费测试继续执行。
Bot 侧栏移组拖拽不属于本次退役范围。

`composer-drag-context` 保留原需求和七条标准，以 `retired` 和明确原因记录退役。
专属拖拽读取和浏览器测试移除，共享测试只去掉失效标签。
验收历史比较允许保留原需求及全部原标准、填写原因的正式退役；删除标准、改写原文或无原因降级仍失败。
退役依然需要负责人批准，门禁不代替人工授权。

## HTTP soak

- 功能验证：`node --test scripts/test/bot-http-soak-harness.test.mjs`。继续检查固定输入、真实工作完成、调度、审批、故障收尾及短测不得冒充完整验收。
- 独立性能验证：先执行 `node scripts/build-workspace.mjs`，再执行 `pnpm run test:bot:soak:performance`。
- 性能执行器以独立子进程运行既有压缩负载，移除覆盖率采集环境，不继承 Node 注入参数；不改变原负载。
- 全量 Release gate 增加独立 `soak-performance` job。失败、取消、跳过或缺失均不能通过 Main release gate。本地 `pnpm run ci` 同样包含它。
- 结果保存在 `test-results/soak-performance/http-soak.json` 和 `performance.json`，CI 无论成败均上传证据。

本地门槛沿用 `scripts/bot-release/workload.v1.json`：`page` / `status` / `receive` 的 p95 不超过 500ms，`search` 的 p95 不超过 1000ms。不传 `--profile` 时 `soak-performance.mjs` 使用 `local`。

GitHub 短时检查显式使用 `pnpm run test:bot:soak:performance --profile github-actions`（`release-gate.yml` 的 `soak-performance` job）。`scripts/bot-release/soak-performance.mjs` 里 `SHARED_RUNNER_P95_MS = 8000`，`performanceResult` 对 `page`、`search`、`status`、`receive` 四项都用这一个上限。这不再是「只把 receive 放宽到 2000ms、其余不变」。8000ms 只拦住共享 runner 上的数秒级停顿；对外的本地 SLO 仍留在 `local`。

`performance.json` 保存 profile 和每项实际门槛。原始 `http-soak.json` 的完整协议判断仍按 workload 原门槛保留，不把 GitHub 短时检查冒充完整浸泡通过。
缺样本、非正常结束或功能失败同样判定性能验证未通过。独立执行不意味着共享机器满足标准硬件条件。
压缩负载的性能通过也不等于完整浸泡或发布验收通过；完整发布证据要求继续有效。

## 本地验证记录（2026-10-21）

- 附件浏览器验收：4/4，通过。文件、图片、URL 附件、移除、失败提示及历史上下文均有覆盖；URL 附件测试模拟远端返回，不依赖公网。
- 核心聊天与审批浏览器回归：4/4，通过。
- SDK：435/435，通过；SDK 构建通过。本次 SDK 仅移除已退役 UI 标签并同步说明，共享上下文测试保留。
- CI 策略及验收阶段回归：74/74，通过。
- 相关上下文、inbox 和 HTTP soak 测试：34/35，通过 34 项；真实 HTTP soak 有一条例行任务仍为 accepted，未在收尾期限完成。
- 独立性能首次运行功能通过，但 receive p95 为 1470ms；构建及测试结束后复测为 607ms，均超过原 500ms 门槛。后一次亦有上述未完成例行任务。
- 前端生产构建、类型检查、静态验收门禁通过；这些结果不代表全量运行门禁通过。

运行日志在 `test-results/composer-retirement/`，两次性能报告分别在
`test-results/soak-performance/` 和 `test-results/soak-performance/after-checks/`。
首次实施后验收保持 `approved`，没有提高阈值、跳过核心测试或自动重试到通过。后续修复及最终结果见下文。

## 两个 soak 阻塞的根因与修复（2026-10-21）

例行任务失败样本中的 `http_op_24` 已成功调用软件一次，产品侧例行记录为 completed，但报告没有包含该任务的完成确认。两个例行提示在同一会话并入后，压缩保留了最新提示和两条成功工具结果；受控模拟模型仍按提示查找待办，较早提示被摘要替代后就漏掉了其结果。现在只对「之前已开始、尚未确认，且当前模型输入实际含同会话成功工具结果」的操作补齐确认。失败结果、别的会话、未知操作及已经确认的操作都不能借此通过；不重放工具，不根据数据库中的副作用直接伪造完成。原本失败的压缩场景已加入回归。

接收延迟的主要 CPU 热点是技能词法路由：群聊提示约 150 个不同词，对本机 238 个技能逐一扫描正文，单次约 120ms；原采样累计约 7 秒花在这里。先缓存标准化字段和有界的逐词匹配，技能字段变更会使缓存失效，长输入不进入缓存；随后让运行时每处理 16 个技能让出事件循环，防止冷缓存扫描连续占用 HTTP 线程。同步路由接口仍保留，所有技能仍参与评分，权重、子串匹配和最终排序不变。

31 条真实慢查询与原实现逐项对照，评分、理由和顺序完全一致；原总耗时 2213ms，缓存实现首次批次 275ms、热缓存批次 109ms。单独加缓存后的两轮性能为 215ms / 657ms，第二轮失败，**这组没有计为通过**；因此进一步加入分批让出事件循环，并重新执行完整验证。中途的诊断采样不计为验收。

所有诊断和失败样本保留在 `test-results/soak-diagnosis/`、`test-results/soak-fix/`。负载、500ms 接收门槛、审批等待、收尾期限和重复调用检查均未放宽。

最终代码按预先约定连续执行两轮独立性能验证，二者都必须通过；构建指纹和负载哈希一致：

| p95 指标 | 第一轮 | 第二轮 | 原门槛 |
| --- | ---: | ---: | ---: |
| page | 114ms | 29ms | 500ms |
| search | 78ms | 27ms | 1000ms |
| status | 72ms | 34ms | 500ms |
| receive | 302ms | 95ms | 500ms |

两轮均完成 320 次测量期读取、34 项测量期工作，调度和审批通过、正常收尾，重复软件调用为 0，每项操作最多 2 轮模型处理。结果分别在 `test-results/soak-fix/final-performance-{1,2}/`，摘要为 `test-results/soak-fix/final-summary.json`。这些是压缩负载验证，不代表已完成 24 小时浸泡或标准硬件发布验收。上表「原门槛」是当天本地 workload 的记录；现行 GitHub 短时检查对四项 p95 使用 8000ms，见上文。

最终相关回归 **234/234** 通过，没有失败或跳过，包括技能路由与提示、例行任务、派发、上下文/inbox、真实 HTTP soak 正常路径与三种异常收尾、独立性能门禁及 CI 汇总策略。core/daemon TypeScript 构建及静态验收门禁通过（扫描 680 个可运行测试文件）。测试日志为 `test-results/soak-fix/related-tests.log`，本次验收状态更新为 `implemented`。

## 会话泄漏浸泡

`scripts/bot-release/session-leak-soak.mjs` 与上面的 HTTP 性能浸泡分开。必须用 `node --expose-gc` 启动，否则退出码 2。每一轮在独立临时目录里拉起生产 `RawAgentRuntime`，写入一条固定消息，跑一轮 heuristic，然后销毁运行时。检查点强制 GC，把 heap、RSS、文件描述符和 SQLite close 状态追加到 `<out>/session-leak-soak.jsonl`。`--out` 不能写进 Git 跟踪目录。省略 `--out` 时落到系统临时目录。默认 `--sessions 200`、`--warmup 20`、`--sample-every 20`。

夜间工作流 [`.github/workflows/soak-fuzz-nightly.yml`](../.github/workflows/soak-fuzz-nightly.yml) 在 cron `30 18 * * *` 和手动 `workflow_dispatch` 时执行：

```bash
node --expose-gc scripts/bot-release/session-leak-soak.mjs --sessions 200 --warmup 20 --sample-every 20 --out "$RUNNER_TEMP/session-leak-soak"
```

失败时该目录进入 artifact `soak-fuzz-repro`（保留 7 天）。它不是 Release gate 的 job。
