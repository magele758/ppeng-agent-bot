# 12 — Sandbox 与执行环境

> **设计原则**：Agent 必须能执行代码（否则就只是聊天机器人），但执行环境必须可控——不能让 agent 把宿主机搞崩、泄露密钥、或无限占用资源。Sandbox 解决的是"如何安全地让 agent 拥有 root-level 能力"。

---

## 四种实现，一个接口

```ts
interface AgentSandbox {
  exec(command: string, opts: ExecOpts): Promise<ExecResult>;
  writeFile?(path, content): Promise<void>;
  readFile?(path): Promise<string>;
  listFiles?(dir): Promise<string[]>;
  cwd?: string;
}
```

由 `RAW_AGENT_AGENT_SANDBOX_KIND` 环境变量选择实现：

| Kind | 隔离级别 | 延迟 | 适用场景 |
|------|----------|------|----------|
| `os` | CWD 隔离 + 超时 | ~0ms | 本地开发（桌面环境） |
| `native` | + env 清洗 | ~0ms | 本地但更安全 |
| `remote-vm` | 完整 VM 隔离 | ~100ms | 云端生产（E2B 等） |
| `microservice` | HTTP 代理 | ~50ms | 企业级沙箱服务 |

### 为什么不只用 Docker？

| 方案 | 问题 |
|------|------|
| Docker container | 启动慢（冷启 1-3s）；文件系统映射复杂；本地开发过重 |
| gVisor | 内核兼容性问题；不支持所有 syscall |
| Firecracker | 太重（为秒级启动 VM 设计，不是毫秒级执行） |
| **分层 sandbox** | **本地用轻量方案，生产用 VM，统一接口** |

关键洞察：本地开发不需要 VM 级隔离（开发者自己的机器），但生产必须有。通过统一接口 + env 选择，做到"开发体验不打折，生产安全不妥协"。

---

## OS Sandbox（401 行，最常用）

### 安全措施

1. **CWD 隔离**：每个 session workspace 有独立根目录——agent 只能在自己的 workspace 内操作
2. **超时强杀**：`RAW_AGENT_BASH_TIMEOUT_MS`（默认 120s）→ 进程树 SIGTERM → 2000ms → SIGKILL；结果仍用 `SandboxExecResult.code` / `signal`，没有 `timedOut` 字段
3. **Env 清洗**：自动移除 `*_KEY` / `*_SECRET` / `*_TOKEN` / `*_PASSWORD` 等模式的环境变量
4. **输出截断**：sandbox 收集 stdout/stderr 时不截断；截断发生在后续工具结果准备路径，由 `truncateToolContent` 处理未归档内容（防 OOM）

### Env 清洗的设计

```ts
// env-sanitizer.ts
const SENSITIVE_PATTERNS = [
  /.*_KEY$/i, /.*_SECRET$/i, /.*_TOKEN$/i,
  /.*_PASSWORD$/i, /.*_CREDENTIAL$/i, /.*AUTH.*/i
];
```

**为什么在 sandbox 层而不是 tool 层？** 因为 bash 命令可以 `printenv`、`cat .env`、`echo $SECRET`——在命令层面无法完全防护，必须在环境层面根除。

---

## Result Redaction（脱敏层）

即使做了 env 清洗，工具输出仍可能包含密钥（比如 `cat config.json` 输出了 API key）。

`redactToolContent(content)` 在截断与落库之前执行。它匹配已收集的实际敏感环境变量**值**（最短 6 字符），不是 AKIA / ghp / Bearer 一类固定正则表。值长度 ≥ 8 时还会匹配 URL / JSON / Base64 变体。命中后替换为 `[REDACTED:<ENV_NAME>]`。`buildRedactionEnv` 会把 `process.env` 与 SecretVault、ALS overrides 合并后再收集。

**设计约束**：脱敏不阻断工具执行——只影响写入 session 和送给模型的内容。agent 的运行不受影响，但 LLM 看不到实际密钥。

---

## 与工具面的完整链路

```
bash tool.execute
  └─ sandbox.exec(command, { cwd, timeout })
       ├─ env 清洗 (native+)
       ├─ spawn child_process
       ├─ 超时 → 终止进程树；设置 `SandboxExecResult.timedOut = true` 并保留 `code / signal`
       └─ 收集 stdout + stderr（sandbox 本身不截断；失败时 `shellExecution` 前置 `[tool_status=failed ...]` 头并保留尾部 `[exit_code=...; signal=...]`）

→ redactToolContent (密钥替换，先于归档与截断)
→ archiveToolResult (maybeArchiveToolResult；若改写内容则跳过截断)
→ truncateToolContent (仅当 archive 未改写内容；防单条输出 120k 字符)
→ persist to session_messages (脱敏后的版本)
→ 送给模型 (模型看到的是安全版本)
```

---

## 验证边界

安全测试应覆盖注入变量清除、受保护路径、unsupported 平台降级、remote backend 未配置、敏感值多次出现和截断前脱敏顺序。redaction 只匹配已收集的实际环境变量值，不是通用秘密扫描器。

---

## 关键文件

| 路径 | 说明 |
|------|------|
| `sandbox/create-agent-sandbox.ts` | factory（按 env 选实现） |
| `sandbox/os-sandbox.ts` | 本地 child_process 沙箱 |
| `sandbox/native-agent-sandbox.ts` | + env 清洗 |
| `sandbox/remote-vm-agent-sandbox.ts` | 远端 VM |
| `sandbox/microservice-agent-sandbox.ts` | HTTP 代理 |
| `sandbox/env-sanitizer.ts` | 环境变量过滤 |
| `sandbox/result-redaction.ts` | 输出脱敏 |
