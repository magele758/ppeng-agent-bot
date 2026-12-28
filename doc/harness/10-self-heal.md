# 10 — Self-Heal

> **愿景**：Agent 不只是帮人写代码——它能自己发现自己写坏了什么，自己修好，自己合并。Self-Heal 是 ppeng 走向"自主维护"的第一步。

---

## 问题：为什么需要自动修复？

Agent 写的代码不一定对。但如果每次都要人来跑测试、看报错、告诉 agent 改什么——agent 就只是"打字更快的人"。

Self-Heal 的目标：**agent 自己发现测试失败 → 自己修复 → 自己验证 → 自己合并**。人类只需要在最后审一眼（或完全自动）。

---

## 设计方案

### 核心流程

```
                    ┌─────────────────────────────────┐
                    │        SelfHealScheduler         │
                    └──────────────┬──────────────────┘
                                   │
        ┌──────────────────────────┼──────────────────────────┐
        ▼                          ▼                          ▼
  创建 git worktree          跑测试                     合并回主仓
  (隔离环境)                 (白名单 npm script)        (可选自动)
        │                          │
        │                    ┌─────┴─────┐
        │                    │  通过？    │
        │                    └─────┬─────┘
        │                     ✅     ❌
        │                     │      │
        │                  merge   创建修复 session
        │                          │
        │                          ▼
        │                    agent 修复代码
        │                          │
        │                          ▼
        │                    重新跑测试
        │                    (loop: maxAttempts)
        └──────────────────────────┘
```

### 为什么用 git worktree？

| 方案 | 问题 |
|------|------|
| 直接在主仓修 | 修复过程中的脏文件影响开发者的工作 |
| git stash | 复杂度高，容易 stash 冲突 |
| 新 clone | 太慢（大仓库 clone 要分钟级） |
| **git worktree** | 独立工作目录和分支，共享 Git object database；进程、网络与仓库外文件并不因此隔离 |

### 为什么不在正常对话 session 里跑？

修复的工具调用（bash/edit_file）不应该混进用户对话——会污染上下文、混淆状态。所以 self-heal 创建**独立的 ephemeral session**，只活在 worktree 内。

---

## 状态机

`SelfHealStatus`（`packages/core/src/types.ts`）取值：`pending` | `running_tests` | `fixing` | `tests_passed` | `merging` | `restart_pending` | `completed` | `failed` | `blocked` | `stopped`。没有 `merge_conflict`；合并失败把 run 标为 `blocked`。

```
pending → running_tests ⇄ fixing
              │
              ├─ 通过且 autoMerge=false → completed
              ├─ 通过且 autoMerge=true  → merging
              │                              ├─ autoRestartDaemon=false → completed
              │                              └─ autoRestartDaemon=true  → restart_pending → completed
              ├─ blocked（工具失败、主仓脏、directory-copy 无法自动合并、合并失败等）
              ├─ stopped（手动停止）
              └─ failed（超出 maxFixIterations）
```

`tests_passed` 是合法状态：调度器在该状态下按 `autoMerge` 转到 `merging` 或 `completed`。测试刚通过时，`finishPassedTests` 在 `autoMerge` 开启时直接进入 `merging`，关闭时直接进入 `completed`。

### 合并策略

| 配置 / 条件 | 行为 |
|------|------|
| `autoMerge: false` | 测试通过后 run 标为 `completed`，不合并主仓 |
| `autoMerge: true` | 需要 git worktree 且有命名分支；`directory-copy` 工作区或解析不到分支则 `blocked`。随后在主仓执行 `git merge --no-edit <worktreeBranch>` |
| 主仓脏 | 合并前要求主仓 `git status --porcelain` 为空。脏树且未成功 stash 则 `blocked`。`RAW_AGENT_SELF_HEAL_AUTO_STASH_MAIN=1`（或 `true`/`yes`）时先 `git stash push -u`，stash 成功且树变干净才继续 |
| `RAW_AGENT_SELF_HEAL_GIT_PUSH` | 合并成功后，该环境变量为 `1`/`true`/`yes` 时 `git push` 到 `RAW_AGENT_SELF_HEAL_GIT_REMOTE`（默认 `origin`）。push 失败则 `blocked`。policy 没有 `autoPush` 字段 |
| `autoRestartDaemon: true` | 合并成功后写入 `daemon_control` 的 `restart_request`，状态改为 `restart_pending`；`false` 则直接 `completed` |

### 合并、构建与重启的实际条件

`advanceMerging` 在合并前先通过 `gitCommitWorktree` 将 worktree 中的未提交修复自动提交到当前分支，并在合并后校验主仓 `HEAD` 确有推进（且相对基线存在新提交）；若无任何实际变更，禁止静默标为 `completed`，改为 `blocked`。

`gitWorktreeClean` 基于 `spawnCapture` 的原始 `rawStdout`（与占位展示文本分离）判定主仓是否干净。预编译 `buildSelfHealWorkspace` 发生在 worktree 内、白名单测试之前；主仓合并成功后、`restart_pending` 之前还会执行 `rebuildMergedRepo`（默认调用 `runSelfHealBuild` 跑 `scripts/build-workspace.mjs`），构建失败则 `blocked` 不触发重启。

合并失败时：仅当本次因 `RAW_AGENT_SELF_HEAL_AUTO_STASH_MAIN` 成功 stash 过主仓，才会 `git merge --abort` 再 `git stash pop`。主仓当时没有自动 stash 时，代码不调用 `gitMergeAbort`。合并成功但 stash pop 失败则 `blocked`。

`scripts/self-heal-flow.sh` 的 stash 是开发者主仓隔离（开跑前 stash、结束后 pop），与合并阶段的 `RAW_AGENT_SELF_HEAL_AUTO_STASH_MAIN` 是两套机制。

---

## 关键约束

1. **白名单测试脚本**：不是随便跑什么——通过 `SelfHealPolicy.preset`（unit/regression/e2e/ci/build）映射到具体 npm script，防止 agent 被诱导跑恶意命令
2. **supervisor 协作**：`scripts/supervisor.mjs`（`pnpm run start:supervised`）在配置 `RAW_AGENT_AUTH_TOKEN` 时自动携带 `Authorization: Bearer <token>` 请求头；拉起 daemon 子进程并经 `waitForHealth` 确认健康后轮询 `GET /api/daemon/restart-request`。发现请求后先优雅重启旧进程并拉起新进程，**待新进程通过 `waitForHealth` 后**再调用 `POST /api/daemon/restart-request/ack`（`acknowledgeDaemonRestart` 删除 `restart_request` 并将 `restart_pending` 标为 `completed`）；若新进程未健康则告警且不 ACK
3. **stash workflow**：`scripts/self-heal-flow.sh` 一键 stash → 自愈 → stash pop，不中断开发者的手头工作。这是 flow 脚本的主仓隔离，合并时主仓是否自动 stash 另由 `RAW_AGENT_SELF_HEAL_AUTO_STASH_MAIN` 决定

---

## 如何评估

至少记录触发原因、preset、每次测试结果、重试次数、最终 merge 状态和人工介入原因。修复耗时与成功率依赖故障类型、模型和仓库规模，不能从 scheduler 实现推导。

---

## 延伸阅读

API 面、`restart-request` ↔ `supervisor.mjs` 握手、`self-heal-flow.sh` 参数（`sheal_*` / `--new` / `NO_STASH`）、与 Evolution/eval 拼图 → **[20-orchestration-evolution-eval.md](20-orchestration-evolution-eval.md) §4**。

## 关键文件

| 路径 | 说明 |
|------|------|
| `self-heal/self-heal-scheduler.ts` | 主调度器 |
| `self-heal/self-heal-executors.ts` | git / npm 原子操作 |
| `self-heal/self-heal-policy.ts` | policy → npm script 映射 |
| `stores/self-heal-store.ts` | SQLite CRUD |
| `scripts/supervisor.mjs` | 轮询 restart-request 并拉起 daemon |
| `scripts/self-heal-flow.sh` | stash → 自愈 → pop |
