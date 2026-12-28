# CI / GitHub Actions 配置指南

## 流水线做什么

仓库根目录 [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) 在 **推送到 `main` 与 `pull_request`** 时跑快速反馈。这条路径**不**自动跑完整 Release pack。`workflow_dispatch` 且未勾选 benchmark baseline 时，`ci.yml` 才调用 [`release-gate.yml`](../.github/workflows/release-gate.yml)；勾选 baseline 时改走 [`benchmark-gate-baseline.yml`](../.github/workflows/benchmark-gate-baseline.yml)。

| Job | 何时 | 内容 |
|-----|------|------|
| **Quick gate** | push / PR | `node scripts/ci/quick-gate.mjs`，超时 2 分钟，证据 `quick-gate-evidence` |
| **Core unit shard** | push / PR | 两片，`fail-fast: false`。`node scripts/build-workspace.mjs` 之后 `node scripts/ci/core-unit.mjs --shard i/2` |
| **Core unit tests** | push / PR | 两片都成功才通过。分支保护用这个检查名 |
| **Main full health** | 仅 PR | 构建 Lab、跑性能检查；main 上的 Full validation 仍红时挡住合并 |
| **PG18 contract** | push / PR | `pgvector/pgvector:0.8.7-pg18-trixie`，`node scripts/ci/pg-contract.mjs --required` |

完整 Release pack 由 [`full-validation.yml`](../.github/workflows/full-validation.yml) 在推送到 `main`、cron `17 */2 * * *` 和手动时调用 `release-gate.yml`。带 `full-validation` 标签的 PR 由 [`pr-release-gate.yml`](../.github/workflows/pr-release-gate.yml) 调用同一份；核心路径 PR 默认只跑 Formal。

`release-gate.yml` 里的阻塞项包括构建、单元测试、formal、SDK、CRAP、验收、浏览器回归、mutation、secrets-gate、soak-performance。`remote-model-smoke` 在配置了 `RAW_AGENT_API_KEY` 时真实调用第三方 API，未配置则跳过。`scripts/ci/release-results.mjs` 不把 `harness`、`compact-ab`、`remote-model-smoke` 算作阻断；mutation 被跳过会让 Main release gate 失败。真模型压缩 A/B 的手动入口见下方「压缩 A/B」。

### PR release gate（CI 分层 A）

分层目标：PR 上左移 Formal；CRAP / 完整 Release pack 仍只在 **main push** 与既有 **定时 Full validation / 发布** 路径阻断。门禁红了先修，再开新功能 PR。

| 触发 | 跑什么 |
|------|--------|
| **每个 PR** | Quick / Core（[`ci.yml`](../.github/workflows/ci.yml)，行为不变） |
| **核心路径 PR**（无 `full-validation` 标签） | 仅 Formal（[`formal-only.yml`](../.github/workflows/formal-only.yml)：Formal + 真实进程验证 / formal coverage lane）。**不**自动跑 unit-coverage 长门、CRAP、mutation 或完整 Release pack |
| **`full-validation` 标签**（可选强制全量） | 完整 [`release-gate.yml`](../.github/workflows/release-gate.yml)，与 Full validation / main push 相同 |
| **main push + 定时 Full validation** | 完整 Release pack（含 CRAP）；数值阈值不变 |

[`pr-release-gate.yml`](../.github/workflows/pr-release-gate.yml) 只读权限，无需写标签即可对核心路径跑 Formal。核心路径由 [`scripts/ci/pr-release-paths.mjs`](../scripts/ci/pr-release-paths.mjs) 的 `detect` Job 判定：

```
packages/core/**  packages/agent-loop/**  packages/capability-gateway/**  packages/api-types/**
apps/daemon/**  specs/formal/**  scripts/formal/**  scripts/crap/**
scripts/ci/validation-*.mjs  scripts/ci/validation-artifacts.mjs  scripts/ci/validation-lane.mjs
scripts/ci/main-full-health.mjs  scripts/ci/release-results.mjs  scripts/ci/reviewed-verification-inputs.mjs
scripts/ci/test-partition.mjs  scripts/ci/verification-evidence.mjs
.github/workflows/{full-validation,pr-release-gate,formal-only,release-gate,ci}.yml
```

仅改 `doc/**`、`docs/**`、`packages/agent-{erp,homeiot,sre,stock}/**`、`apps/web-console/**`、`apps/desktop/**` 的 PR 仍只跑 Quick/Core。Formal 阈值与 CRAP 数值规则不放宽；改变的只是「何时在 PR 上跑 / 是否阻断 PR 合并」。


## main 发布卡点

`release-gate.yml` 是可复用 workflow。**npm 与 Docker 发布改为强制阻断**：只有同一工作流 revision 的门禁成功才允许发布；失败、取消、跳过均不放行。这不等同于已配置 GitHub main 分支保护，也不覆盖桌面发布或本地直接发布命令。

| 调用方 | 时机 | 当前策略 | 边界 |
|---|---|---|---|
| `full-validation.yml` | 推送 `main`、cron `17 */2 * * *`、手动 | 完整 Release pack | 普通 PR 不走这里 |
| `pr-release-gate.yml` | PR 带 `full-validation` 标签 | 与 Full validation 同一份 release gate | 核心路径且没有该标签时只跑 Formal |
| `ci.yml` | 手动 `workflow_dispatch`，且未勾选 benchmark baseline | 调用完整 release gate | 普通 push / PR 不跑这个 job |
| `publish-npm.yml` | 推送 tag `npm-v*`、手动 Run workflow，或 `npm-v*` 正式 Release | publish 必须等待 release-gate 成功 | 普通分支 push / PR 不触发；dry run 也不绕过门禁；桌面 `v*` Release 会启动但在选择步骤跳过 |
| `docker-nightly.yml` | main / 定时，且需要重打镜像 | build 与 gate 并行，push 必须等待两者成功 | PR 只构建冒烟；force 只绕过 SHA 去重，不绕过测试 |

`scripts/test/release-workflow-policy.test.mjs` 校验这些依赖与成功条件，并执行真实汇总 shell 的 125 种状态组合（tests × crap × acceptance）。失败时仍上传 `release-test-evidence`（已有的 Playwright / fast eval 结果）与 `crap-report`，保留 14 天；不保证测试中断前尚未生成的报告存在。

### Flaky 单测策略

gate 里的 `test:unit`（两个 Job 各跑一次，含覆盖率那次）经 [`scripts/ci/retry-failed-tests.mjs`](../scripts/ci/retry-failed-tests.mjs) 执行：

- 首轮失败时，把**失败的测试文件**各自单独用 `node --test <file>` 重跑**一次**；
- 重跑通过 = **flaky**：默认判红；仅 `scripts/ci/known-flaky.json` 中精确匹配文件、测试标题且附理由的条目可豁免。仍出 `::warning title=Flaky test (...)`（挂在对应文件上）、step summary 写「Flaky tests」表格，并上传 artifact `flaky-tests-unit` / `flaky-tests-unit-coverage`（JSON，保留 30 天，无 flaky 时也上传空列表，供健康报告统计）；
- 重跑仍失败 = 真失败，gate 红；
- 不重试的情况（直接判红）：失败无法归到具体文件（如 runner 崩溃），或失败文件超过 10 个（更像真回归）。

`scripts/test/bot-http-fixed-window.test.mjs` 的固定窗口断言量的是窗口自己的 `observedElapsedSeconds` / `deadlineOvershootMs`，不再用进程 `Date.now()` 墙钟。调度延迟不再需要 known-flaky 豁免。独立 HTTP regression 步骤和脚本没有失败重跑逻辑，因此无需另设豁免通道。

regression / integration 不重试（单 daemon 有状态流程，重跑会掩盖真问题）。E2E 由 [`playwright.config.ts`](../playwright.config.ts) 在 CI 上 `retries: 1` + `failOnFlakyTests`：重试只用于留 trace 与区分 flaky，**flaky 用例仍判红**。

验收结果同样保留首轮失败，重试恢复不会记作干净通过；已登记例外仍显示告警，持续失败绝不豁免。

Main release gate 对 mutation 和真模型 smoke 保持阻断；缺密钥的可选模型检查可跳过，真模型 smoke 实际失败或取消会阻断。Compaction A/B 与 Harness 一样作为非阻断诊断：真实结果仍写入日志和 step summary，失败或取消不阻断 Main。实时模型输出具有非确定性，单次 `quality_regression=true` 不能作为稳定、可复现的发布回归证据；保留原始 job 状态和报告供排查，不把诊断失败伪装成通过。Harness 暂为非阻断诊断：仍等待并在日志和 step summary 报告真实结果，独立 Harness 工作流继续保留失败状态和证据，不伪装成质量通过。starter 仅有 12 个案例，少于要求的 30 个；在具备符合要求的实验前，将它作为 Main 阻断项会导致有密钥时永久失败。质量阈值不降低、不复制案例凑数；待合格实验就绪后再恢复 Main 的阻断规则与对应测试。

必需的 mutation Job 若被跳过，会有意使 Main release gate 失败（fail-closed）。

验收门禁对比 Git 基线，拒绝已批准标准降级、退休或删除。CRAP 同样读取基线版本的债务记录，拒绝候选版本放宽基线；新增扫描的 web-console 既有债务仅从基线源码推导，零覆盖率债务不享受任何宽限。CI checkout 获取完整历史；本地需要 origin/main。

### 门禁健康报告

```bash
pnpm run ci:gate-health              # 默认最近 30 次 CI 运行（main + PR）
pnpm run ci:gate-health --limit 50 --json
```

[`scripts/ci/gate-health.mjs`](../scripts/ci/gate-health.mjs) 只读（`gh run list` / `gh api` GET / `gh run download`，需本机 `gh` 已登录）：统计 `Release gate / Main release gate` 通过率（分 main / PR）、最常失败的 Job / Step、flaky artifact 里的 flaky 次数，以及 `main` 分支保护是否已把该检查设为 required（无权限或未配置时如实显示）。决定是否收紧/放宽门禁前先看它。

### 启用分支保护

gate 只卡发布；要让**合并**也被卡住，需要仓库管理员在 GitHub 上配置一次（Actions 无权代劳）：

1. 仓库 → **Settings** → **Branches**（新版界面在 **Rules → Rulesets**，新建 ruleset 指向 `main`，选项同下）。
2. **Branch protection rules** → **Add rule**（已有则 **Edit**），**Branch name pattern** 填 `main`。
3. 勾选 **Require status checks to pass before merging**。
4. 勾选 **Require branches to be up to date before merging**。
5. 在搜索框分别选中 **`Quick gate`**、**`Core unit tests`**、**`Main full health`**（列表只显示近期跑过的检查；搜不到先让任一 PR 跑一次 CI）。`Release gate / Main release gate` 仍是发布证据，不代替这三项合并条件。
6. （建议）勾选 **Do not allow bypassing the above settings**，保存 **Create / Save changes**。

配置后 `pnpm run ci:gate-health` 的 `Branch protection` 一行会显示 `required: yes`。未配置时 CI 失败只是红叉，不会阻止合并。

## 本地与 CI 对齐

```bash
nvm use                    # .nvmrc 与发布门禁统一使用 Node 22
pnpm install --frozen-lockfile                     # 恢复锁定依赖；不要靠放宽版本/基线解决工具冲突
pnpm run ci
```

等价于：构建 + 单元测试 + 验收标准静态追踪 + formal 不变量/MockLLM + fast eval（失败退出）+ 能力评估引擎 simulation 自检 + npm tarball 安装/运行自检 + CRAP 门禁 + HTTP 回归 + 集成测试 + E2E。Playwright 输出到 `test-results/playwright`，保留其他测试证据，flaky 重试成功仍失败。发布边界见 [发布可靠性计划](RELEASE_RELIABILITY_PLAN.md)，真实模型 A/B 与提示词回归见 [Harness 评估](HARNESS_EVALUATION.md)。
CI 里的验收门禁基于测试结果（JUnit）判定；本地对齐用 `pnpm run test:acceptance:full`，见 [`ACCEPTANCE_GATE.md`](ACCEPTANCE_GATE.md)。


## 配置第三方模型（Repository secrets）

在 GitHub：**Settings → Secrets and variables → Actions → New repository secret**。

### OpenAI 兼容（默认远程冒烟）

| Secret 名称 | 说明 |
|-------------|------|
| `RAW_AGENT_API_KEY` | API Key（**有此项才会跑 remote-model-smoke**） |
| `RAW_AGENT_BASE_URL` | 例如 `https://api.openai.com/v1` 或你的中转 `https://xxx/v1` |
| `RAW_AGENT_MODEL_NAME` | 模型名，如 `gpt-4o-mini` |

可选 **Variables**（Settings → Secrets and variables → Actions → **Variables**）：

| Variable 名称 | 说明 |
|---------------|------|
| `RAW_AGENT_USE_JSON_MODE` | 第三方不支持 `response_format` 时设为 `0`（会传给远程冒烟） |
| `RAW_AGENT_CI_PROVIDER` | 设为 **`anthropic-compatible`** 时走 Anthropic 冒烟步骤；否则走 OpenAI 兼容步骤 |

### Anthropic 兼容

1. 将 **Variable** `RAW_AGENT_CI_PROVIDER` 设为 **`anthropic-compatible`**。  
2. 配置 **Secrets**：

| Secret | 说明 |
|--------|------|
| `RAW_AGENT_API_KEY` | Anthropic API Key |
| `RAW_AGENT_ANTHROPIC_URL` | 如 `https://api.anthropic.com/v1` |
| `RAW_AGENT_MODEL_NAME` | 如 `claude-3-5-haiku-20241022` |

（`RAW_AGENT_BASE_URL` 在 Anthropic 分支里可作为备用，适配器优先读 `RAW_AGENT_ANTHROPIC_URL`。）

## 远程冒烟脚本在测什么

[`scripts/remote-smoke.mjs`](../scripts/remote-smoke.mjs) 会：

1. 用环境变量创建 `RawAgentRuntime`（与 daemon 相同适配器逻辑）；  
2. 创建一条 Chat，要求模型回复包含 `OK`；  
3. 不满足则退出码非 0，CI 失败。

便于确认 **密钥、BASE_URL、模型名** 在 CI 环境中可用。

上游返回 **401 Unauthorized** 时，Secrets 已被注入，但中转站拒了这组凭证。请在仓库 **Settings → Secrets and variables → Actions** 核对：

- 名称必须正好是 `RAW_AGENT_API_KEY` / `RAW_AGENT_BASE_URL` / `RAW_AGENT_MODEL_NAME`（仓库 Secrets，不是个人 profile）
- 值不要带引号、不要带 `Bearer ` 前缀、不要多换行；粘贴后重新 Save
- `RAW_AGENT_BASE_URL` 一般要带 `/v1`（如 `https://api.openai.com/v1`）
- `RAW_AGENT_MODEL_NAME` 必须是这把 key **有权调用**的模型；中转站对未授权模型常直接 401
- 密钥在该中转站仍然有效、有余额；GitHub Actions 出口 IP 未被对方拉黑

CI 日志会打一行 `key_len=… base_has_v1=…`（不打印密钥或主机名），便于对照。

## 压缩 A/B（真模型，仅手动）

独立 workflow [`.github/workflows/compact-ab.yml`](../.github/workflows/compact-ab.yml)，**不跟 push / PR**。在 Actions 选 **Compact A/B → Run workflow**。

[`scripts/compact-ab-eval.mjs`](../scripts/compact-ab-eval.mjs) 会：

1. 写入与 Lab 相同的 `daemon_control.compact_settings`（不新增功能开关环境变量）；
2. 在 transcript 里植入三条超 `minChars` 的真实 bash stdout（`ls -la` 目录、`git status`、一段 node:test 失败栈）。探针是 listing 里的 tarball 文件名，只出现在 `ls` stdout，不出现在 user 指令或命令行参数里；助手正文默认**不复述**该文件名（`silent`）；
3. 对 `keep_recent` 与 `after_text_assistant` 各问一次「listing 里的 tarball 文件名是什么」；
4. 报告写清 tool 名、stdout 摘要、silent/restated 召回、token、折叠字数，作为 artifact `compact-ab-report` 上传。

质量回退只写进报告的 `quality_regression`；接口失败或空回复才会失败。默认 `silent`；Run workflow 时可填 `silent,restated`。本地：`pnpm run test:compact-ab`。启发式模型下脚本直接 skip。分析结论见 [`doc/harness/04-context-economics.md`](harness/04-context-economics.md)。

## 窄合约、去抖、夜间浸泡与成对评估

这些工作流不在每次 push / PR 的 Quick gate 里。对应测试在哪，见 [`TESTING.md`](TESTING.md#已落地的窄检查)。

### 多 OS 窄合约

[`.github/workflows/multi-os-contract.yml`](../.github/workflows/multi-os-contract.yml) 可手动启动，并在每天 19:45 UTC（cron `45 19 * * *`）运行。拉取请求只在改到下列路径时启动：

- `packages/core/src/sandbox/**`
- `packages/core/src/workspace/**`
- `packages/core/src/storage.ts`
- `packages/agent-loop/src/mini.ts`
- `packages/agent-loop/src/assembly/**`
- `scripts/ci/test-tmpdir.mjs`
- `scripts/test/helpers/create-temp-dir.mjs`
- `.github/workflows/multi-os-contract.yml`

矩阵是 `macos-15`（arm64）和 `ubuntu-24.04-arm`（Linux arm64），`fail-fast: false`。Node 读 `.nvmrc`（`node-version-file`）。两台都设置 `SANDBOX_E2E_REQUIRE_ENFORCEMENT=1`，先 `node scripts/build-workspace.mjs`，再跑 `os-sandbox-e2e.test.js`、`file-tool-boundaries.test.js`、`approval-sandbox-matrix.test.js`、`process-group-lifecycle.test.mjs`，以及 `packages/agent-loop` 的 `src/assembly/create-assembled-loop.test.ts`（mini 静态导入图不得带 Node 内置模块）。JUnit 写到 `test-results/multi-os-contract/node.xml` 与 `mini.xml`，无论成败都上传。

### 手动去抖

[`.github/workflows/deflake.yml`](../.github/workflows/deflake.yml) 只有 `workflow_dispatch`。`runner_kind` 为 node、vitest 或 playwright，`test_target` 必填，`repeats` 默认 10（整数 1 到 100）。禁止重试，一轮失败不停下一次，每轮使用独立临时目录，并上传 `deflake-report`。

### 夜间浸泡与解析 fuzz

[`.github/workflows/soak-fuzz-nightly.yml`](../.github/workflows/soak-fuzz-nightly.yml) 的 cron 是 `30 18 * * *`，也可手动。唯一 job `soak-fuzz` 先跑 `node --expose-gc scripts/bot-release/session-leak-soak.mjs --sessions 200 --warmup 20 --sample-every 20`，再跑 `node --experimental-strip-types scripts/ci/run-parser-fuzz.mjs --duration-ms 60000 --seed ${{ github.run_id }}`（经 worker 线程强制硬超时终止同步死循环，同时可用日志中打印的 `--seed <n>` 精确复现）。失败才上传 `soak-fuzz-repro`（保留 7 天）。这不是 Docker nightly，也不是 release gate 里的 `soak-performance`。

### 拉取请求成对评估

[`.github/workflows/eval-pr.yml`](../.github/workflows/eval-pr.yml) 在改到 `packages/core/src/model/prompt-builder.ts`、`packages/core/src/tools/**`、`packages/core/src/bots/**` 或 `scripts/agent-eval/**` 的同源 PR 上，对 merge-base 跑 `scripts/agent-eval/experiments/session-regression.json` 与 `session-capability.json`。没有 `RAW_AGENT_API_KEY` 或 `HARNESS_EVAL_API_KEY` 就跳过比较。报告 `verdict` 为 `blocked`（基线本身不完美）不让 PR 失败；候选相对基线退步才失败。输出在 runner 临时目录，不写 `doc/eval-results/`。

### 裸 spawn 门禁

`scripts/ci/check-raw-spawn.mjs` 用 TypeScript AST 扫描 `packages/*/src` 与 `apps/*/src`（排除测试文件）里对 `child_process` 的 `spawn`、`spawnSync`、`exec`、`execFile`、`execFileSync` 调用，包括别名和命名空间导入。调用必须显式传入经 `sanitizeSpawnEnv` 构造的 `env`，或者位于写明理由的底层沙箱/工具白名单文件。配套测试是 `scripts/test/check-raw-spawn.test.mjs`。脚本由并行分片 `w2-private-test-support-and-raw-spawn-gate` 落地；本说明记录的是该分片的契约，本提交不包含脚本本身。

## Fork 的 Pull Request

来自 **fork** 的 PR **无法读取本仓库 Secrets**，因此 `remote-model-smoke` 不会运行（`RAW_AGENT_API_KEY` 视为空）。主 Job 仍会完整跑通。

## SDK examples（未接入门禁）

`pnpm run test:examples` 跑 `packages/core/examples/`（`@ppeng/agent-core` 嵌入场景验收，见 [`EMBEDDING_SDK.md`](EMBEDDING_SDK.md)）。目前**不在** `pnpm run ci` / GitHub Actions 内，需本地或 PR review 时手动跑；后续观察稳定后再考虑纳入。

## 每日 Docker 镜像（GHCR）

[`.github/workflows/docker-nightly.yml`](../.github/workflows/docker-nightly.yml) **每天最多推一组最新镜像**（daemon + web 同一次），**代码没更新则跳过**。

| 项 | 说明 |
|----|------|
| 触发 | 合入 `main` 且触及镜像相关路径；每天 16:00 UTC（北京时间 00:00）；也可 Actions 里 `workflow_dispatch`。**仅合入文档不会打** |
| 跳过 | 现有 `*:nightly` 的 OCI label `org.opencontainers.image.revision` 已等于当前 `HEAD` 则不打。不是「过去 24h 有没有 commit」——昨天没编过的提交第二天仍会打 |
| 强制 | `Run workflow` 勾选 **force**（忽略 SHA 匹配） |
| 分支 | 只在默认分支推送；PR（改到 Dockerfile / 本 workflow / 部署冒烟脚本时）只构建 + 部署冒烟，不登录 GHCR、不推 |
| 冒烟 | 推送前先在 runner 上跑镜像，见下方「推送前部署冒烟」 |
| 卡点 | 部署冒烟、镜像验证和 release gate 必须全部成功，否则不推送 |
| 不含 | Evolution、真模型调用、桌面安装包（见下方「桌面产物」） |

镜像（仓库名会转小写）：

```text
ghcr.io/<owner>/<repo>/daemon:nightly
ghcr.io/<owner>/<repo>/daemon:latest
ghcr.io/<owner>/<repo>/web:nightly
ghcr.io/<owner>/<repo>/web:latest
```

先构建并加载两个镜像，按实际 image ID 完成隔离容器冒烟，再推送 `sha-<SHA>`、`nightly` 与 `latest`（单个镜像指向同一 digest）。测试后不重新构建；证据记录 exact image IDs。两个镜像标签更新不是原子事务。首次推送后若包是 private，在 GitHub **Packages** 里把 `daemon` / `web` 改成 Public 即可匿名 pull。

```bash
docker pull ghcr.io/<owner>/<repo>/daemon:nightly
docker pull ghcr.io/<owner>/<repo>/web:nightly
```

用这组镜像跑集群：`deploy/compose/docker-compose.k8s.yml`，或 `kubectl apply -k deploy/k8s/compose`（见 [`deploy/README.md`](../deploy/README.md)）。

跳过判定：`node scripts/docker-nightly-should-build.mjs --self-test`。

### 推送前部署冒烟

`docker-nightly.yml` 的 job 顺序：

1. **self-test**：跳过逻辑自测 + `scripts/test/deploy-smoke-lib.test.mjs`。
2. **decide**：nightly 已是当前 SHA 则整条跳过（PR 不跑）。
3. **build**（`Build images + deploy smoke`）：用 buildx 构建 daemon / web 并 `load` 到 runner（**不推**，GHA 缓存照旧）；
   建 docker network，daemon 用 `RAW_AGENT_MODEL_PROVIDER=heuristic`、临时 state、随机 `RAW_AGENT_AUTH_TOKEN`，web 用同一 token 且
   `DAEMON_PROXY_TARGET=http://daemon:37070`；然后跑 [`scripts/deploy-smoke.mjs`](../scripts/deploy-smoke.mjs)（检查项见
   [`DEPLOYMENT.md`](DEPLOYMENT.md)「部署冒烟」）。结果写 step summary，JSON 作为 artifact `deploy-smoke` 上传；失败时打印容器日志。
   另跑 `scripts/release/image-smoke.mjs` 检查同一对镜像的鉴权、SSE 与重启持久化，上传 `image-smoke-evidence`。
   任一检查失败则 build 红；非 PR 且检查通过时把镜像 `docker save` 成 artifact `nightly-images`（保留 1 天）。
4. **release-gate**：与 build 并行。
5. **push**：gate 与 build 均成功才运行；下载第 3 步的 tar 与镜像证据，`docker load` 后比对实际 image ID，再按该 ID 推送 SHA 标签与别名，不重新构建。

| 场景 | 结果 |
|---|---|
| 冒烟失败（main / 定时 / PR） | build 红，`push` 跳过 |
| gate 失败、取消或跳过 | `push` 跳过 |

## 桌面产物（macOS arm64 / Linux × x64 / arm64）

[`.github/workflows/desktop.yml`](../.github/workflows/desktop.yml) 打 **3 套** Electron 安装包。每套在对应 arch 的 runner 上编译 Next standalone 和 `server-bundle`，避免交叉编译 `sharp` / `@next/swc`。

**不要打 Windows。** GitHub 的 Windows runner 上打包脚本无法启动 `pnpm.cmd`（EINVAL）。不要加回 `win-x64`、`win-arm64`。

**不要加回 Intel Mac（darwin x64 / `mac-x64`）。** 用户太少，原先在 `macos-14` 上用 Node x64（Rosetta）打包也很慢。不要加已退役的 `macos-13` / `macos-14`，也不要把 `macos-latest` 当成 x86 Mac runner。Apple Silicon 保留：`mac-arm64` 跑在 `macos-15`。Linux 的 x64 / arm64 保留。

| 产物 id | Runner | 文件 |
|---------|--------|------|
| `mac-arm64` | `macos-15` | `RawAgent-<ver>-mac-arm64.dmg` |
| `linux-x64` | `ubuntu-latest` | `RawAgent-<ver>-linux-x64.AppImage` |
| `linux-arm64` | `ubuntu-24.04-arm` | `RawAgent-<ver>-linux-arm64.AppImage` |

| 项 | 说明 |
|----|------|
| 触发 | 每天 17:00 UTC（北京时间 01:00）打齐 3 套；Actions → **Desktop artifacts** → Run workflow（可只打一套）；推送 `desktop-v*`（agent 可用，不发版；`desktop-v0.1.0-mac-arm64` 只打一套）；推送 `v*` 打齐并挂到 GitHub Release。定时仅在默认分支生效 |
| 不含 | Docker nightly、Evolution、真模型、Apple 公证（CI 不签名，仅 ad-hoc） |
| Mac 打开 | 未公证时系统会报「已损坏」。M 系列用 `mac-arm64` DMG，先 `xattr -cr` 再打开，见 [`apps/desktop/README.md`](../apps/desktop/README.md) |
| 本地 | `pnpm run build:desktop`（当前机器）；或 `--platform mac\|linux --arch x64\|arm64`。Windows 不是打包目标 |

本地交叉打别的 OS/arch 不可靠：请用对应 runner 或同架构机器。

## npm 包（@mage-ai-lab/api-types、@mage-ai-lab/agent-loop）

操作清单见 [`NPM_PUBLISH.md`](NPM_PUBLISH.md)。[`.github/workflows/publish-npm.yml`](../.github/workflows/publish-npm.yml) **不跟普通分支 push / PR**，只在推送 tag `npm-v*`、手动运行或 `npm-v*` 正式 Release 时启动。脚本是 [`scripts/publish-npm-packages.mjs`](../scripts/publish-npm-packages.mjs)：编译后把工作区 `@ppeng/*` 改写成 `@mage-ai-lab/*`，打包并在隔离 consumer 安装，检查 exports、类型和 mini 运行后才发布同一 tarball，不改仓库里的包名。`pnpm run test:package` 仅验证，不访问发布接口、不需要 token；证据含 SHA256。

| 项 | 说明 |
|----|------|
| 触发 | 推送 tag `npm-v<version>`（发布 `package.json` 里已提交的版本；Cursor 项目用这条，因为 GitHub App 不能 `workflow_dispatch`）；Actions → **Publish npm** → Run workflow（`patch` / `minor` / `major` / `republish`，可勾选 dry run）；或把 tag `npm-v<version>` 的 GitHub Release 标成正式版 |
| 认证 | npm Trusted Publisher（OIDC，`id-token: write`，npm 11.12.0）。工作流不读取 `NPM_TOKEN` |
| 版本 | tag 推送不改版本，发已提交的版本；已在 npm 上则跳过。手动 `patch`/`minor`/`major` 取两个包的仓库版本和 npm 已发版本中较高者再递增，提交并推送 `npm-v<version>`。手动 `republish` 时若都已存在则失败 |
| 卡点 | `publish` 必须等待 release gate 成功（含 dry run），失败、取消、跳过均不发布 |
| 本地 | `npm login` 后 `pnpm run publish:npm`；只打包不上传：`NPM_PUBLISH_DRY_RUN=1 pnpm run publish:npm` |

## 与本项目环境变量总表

完整变量说明见根目录 [`.env.example`](../.env.example)。Daemon / 本地调试可复制为 `.env`；CI 中仅注入你在 Workflow 里写的 `env` 与 Secrets/Variables。
