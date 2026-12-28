# A/B 发布库（Stable / Candidate）

> **编排器已退役**：`scripts/release-orchestrator.mjs` 与 `pnpm run release*` 已删除，当前没有 A/B 发布 CLI。
> `scripts/release/` 保留为带单测的库；能力准入用 `pnpm run agent:quality:gate`（见 [`LIVE_BOT_QUALITY.md`](LIVE_BOT_QUALITY.md)），部署冒烟用 `pnpm run deploy:smoke`。

## 保留的内容

- **门禁**：`scripts/release/gates.mjs`（G0–G3）
- **部署后端**：`deploy-backend-compose.mjs` / `deploy-backend-helm.mjs`（`docker compose --profile stable|candidate`，Helm `values-candidate.yaml`）
- **晋升与回滚**：`quality-promotion.mjs` → `deploy-smoke-step.mjs`，细节见 [`DEPLOYMENT.md`](DEPLOYMENT.md)「自动回滚」
- **报告**：`report-builder.mjs` 写 `doc/evolution/reports/<release_run_id>.json` + `.md`；HTTP `GET /api/evolution/reports`、`/api/evolution/report/:id`

## 门禁

| 关卡 | 内容 |
|------|------|
| G0 | build + test:unit + 可选 EVOLUTION_HARNESS_GATE |
| G1 | 真实 Candidate 地址的 health/readiness + candidate 只读契约 suite（不启动替代 daemon） |
| G2 | regression + integration + e2e（打 Candidate URL） |
| G3 | Bake 期满 + G0/G1/G2 全绿 + 固定 SHA/镜像身份 |

每次部署前用 `beginCandidateDeployment` 开启新的 `deployment_generation`，清空旧门禁、镜像身份与 bake；失败或中断也不能继承旧绿灯。G0 证据绑定该部署编号和源码 SHA，G1/G2 另绑定 exact image IDs/digests，G3 检查一致性。旧版没有绑定证据的报告需重新部署与验证。

晋级前记录并核对 Compose image IDs / Helm 已就绪 Pod 的 image digests；固定该组镜像，不重建。缺失 stable、镜像身份不一致、schema 未知或版本不同均拒绝自动晋级，先完成备份与迁移/恢复演练。晋级后的 stable 探测失败，Compose 恢复之前 IDs（绝不把 ID 当 tag），Helm 回滚之前 revision；恢复后重新核对实际镜像身份，再通过探测才记录 `rolledBack=true`。外层部署冒烟失败触发的恢复也必须重跑冒烟；命令失败、镜像不符或恢复后的冒烟失败均为 `backlog`，不能宣称恢复成功。

**Helm 旧版本前提**：回滚目标 revision 的 Deployment manifest 必须已经使用与当前 Pod 一致的 `repository@sha256:...`。如果旧 manifest 仍用 `latest` 等 tag（即使当前 Pod 有 digest），自动晋级会在变更 stable 前拒绝执行，提示先固定 stable digest。这样保留原 revision 的 chart/config 回滚语义，也避免先回滚到不确定的镜像再补救。candidate 清理仅停止/删除候选服务，保留状态卷，不执行会影响 stable 的全项目 down。

这些路径已用失败注入和命令契约测试验证，尚未在生产 Compose/Helm 集群演练。G1/G2 不是模型能力实验；新功能/系统提示词的真实模型比较见 [Harness 评估](HARNESS_EVALUATION.md)。

## Compose ↔ Helm 对齐

| Concern | Compose | Helm |
|---------|---------|------|
| Candidate daemon | `http://127.0.0.1:37071` | Service DNS + 37070 |
| Candidate web / e2e | `http://127.0.0.1:33001` | Ingress / port-forward |
| DAEMON_PROXY_TARGET | `http://daemon-candidate:37070` | `values-candidate.yaml` |
| RAW_AGENT_AUTH_TOKEN | web-b + daemon-b 同源 | Secret 双 Deployment |
| State | `agent-state-candidate` volume | PVC |
| 切换后端 | `EVOLUTION_RELEASE_BACKEND=compose` | `=helm` |

## 相关文档

- 能力地图：[`SELF_EVOLUTION_V2.md`](SELF_EVOLUTION_V2.md)
- Evolution 管线：根目录 `AGENTS.md` / `pnpm run evolution --help`
