# BRIEF: Bot 记忆 + 无限流（ppeng-agent-core / magele758/ppeng-agent-bot）

## 授权与范围
- 用户授权：t1079u（推进到完成为止；herdr-flow 检查到没问题）
- 本工作树：独立的 bot-memory worktree（不要把本机绝对路径写进提交）
- 基线：`origin/main` @ `8218013a5b8c4f3cfaca65c86e9f28cb1b5b763a`（独立 tip CI/FV 红是既有问题，不要当成本任务去修 main，不要 force-push main）
- **不要**叠到未合并的 item1 包 `feat/fix-upload-multiimage-session-memory-audit` @ `3062b19d`；该包只读参考。若文件重叠到必须叠上去，先停下来报告，不要擅自 stack。
- **不要**碰 `#577` / `ba813f95`；不要开/合 item1 的 PR；不要 merge 进 main。
- 不要使用或弄脏这些 space / 目录：`ppeng upload-memory review`、`ppeng 1`、`ppeng 上传记忆修复`、主 checkout、`ppeng-upload-memory-audit-fix`。

## 目标（事项 4）
实现 **Bot 记忆** 与 **无限流对话**，保证：
1. 长对话不会撑爆 context window（压缩 / fold / 预算 / 续聊同一 session 等既有机制要真正形成产品能力）。
2. 记忆能跨流续写、跨压缩仍可召回；identity / decisions / session memory 连续。
3. **隔离不回退**：具名无身份子代理（mode=subagent + 继承 userId/tenantId、无 bot access）必须对 `memory_set` 与 turn-end distill **session-bound**（见 3062b19d 的修复意图；在 main 基线上重新实现/加固，不要直接 cherry 整包 item1）。
4. **拆多个 PR**：至少 Bot 记忆 vs 无限流；能更干净就再拆。只开 PR，自己不合 main，不 force-push，不 squash-merge。

## 执行方式（强制）
1. **先分析**现状（packages/core memory、auto-compact、context-compiler、bot history/memory、acceptance 用例），写清缺口与 PR 切分，再动手。
2. 然后用 **herdr-flow**（`hflow`）实施并反复检查，直到 herdr-flow **找不到问题**（audit 通过 / verdict clean）。Skill：`~/.agents/skills/herdr-flow/SKILL.md`。工具：`hflow`、`hc`、`herdr-app`。`GIT_PAGER=cat`。
3. 推荐编排：分析 →（必要时 race/decompose）实现 → 定向测试 → `hflow audit` 冻 SHA 盲审 → 修到 clean → 开多个 PR。
4. 只报告你**实际跑过**的测试。
5. 本机可见前台工作；不要藏 shell 偷偷起 hflow；不要 `--sandbox`。

## 成功标准
- 多个已推送分支 + 已开 PR URL（完整 SHA）
- herdr-flow run ids 与 verdicts；独立复测结果
- 不污染 item1 / #577 / main tip

做完后在本终端用清晰中文总结：分支、SHA、PR、herdr-flow 结论、剩余风险。
