# Deployment

## Phase 2A：单机蓝绿 supervisor（默认启用）

在仓库根目录构建好 daemon 及依赖后，直接启动 supervisor 即可启用单机蓝绿双端口热切流（**不要同时启动占用同一端口的 Compose daemon**；如需回退旧版先停后启直连模式，显式设置 `SUPERVISOR_BLUE_GREEN=0`）：

```bash
RAW_AGENT_DAEMON_PORT=37070 pnpm run start:supervised
```

- 同机 web-console 设置 `DAEMON_PROXY_TARGET=http://127.0.0.1:37070`。这个端口由 supervisor 监听，两个 daemon 槽位只用本机回环端口。
- 向 supervisor 发送 `SIGUSR2` 或通过 `restart-request` 触发切流。新槽位就绪后才接收新请求；启动失败或就绪超时则旧槽位继续服务。旧槽位排空时，控制台收到 SSE `draining` 会自动重连。
- 两个槽位只在交接时短暂共用 SQLite，后台任务保持单活。此模式不改变 Compose 或 K8s 的副本策略。详见[切流检查、退出宽限与 SQLite 约束](../doc/DEPLOYMENT.md#phase-2a单机蓝绿切流)。

## Docker Compose（本地/单机部署）

```bash
# 在仓库根目录准备 .env（复制并填入模型 API key）
cp .env.example .env

# 启动全部服务（本机 build）
cd deploy/compose
docker-compose up --build

# 后台运行
docker-compose up -d --build
```

服务启动后：
- daemon API：http://localhost:37070
- web 控制台：http://127.0.0.1:33815（对话区「配置模型」填写 Base URL / API Key，会自动发现模型列表，不必写进 `.env`）
- 操作演示：[doc/lab/lab-model-setup-autodiscover.mp4](../doc/lab/lab-model-setup-autodiscover.mp4)

## Docker Compose（GHCR / Kubernetes）

拉每日镜像、不在集群里 build。对应清单：`k8s/compose/`（`kubectl apply -k`）。

```bash
cd deploy/compose
cp .env.k8s.example .env.k8s
# 可选：填 RAW_AGENT_AUTH_TOKEN；模型建议进 Lab，不必写进 env
docker compose --env-file .env.k8s -f docker-compose.k8s.yml up -d
```

```bash
# K8s：namespace ppeng，web 为 NodePort，daemon 仅 ClusterIP
kubectl apply -k deploy/k8s/compose

# 可选密钥（Lab 未配置时的模型回退 / 同源鉴权）
kubectl -n ppeng create secret generic ppeng-runtime \
  --from-literal=RAW_AGENT_AUTH_TOKEN= \
  --from-literal=RAW_AGENT_API_KEY= \
  --from-literal=RAW_AGENT_BASE_URL= \
  --from-literal=RAW_AGENT_MODEL_NAME=

# 私有 GHCR 时再加 imagePullSecret，见 GitHub Packages 登录文档
# 换 tag：在 kustomization.yaml 改 images[].newTag，或
# kubectl -n ppeng set image deploy/daemon daemon=ghcr.io/magele758/ppeng-agent-core/daemon:latest
```

`kompose convert -f deploy/compose/docker-compose.k8s.yml` 也能转，但仓库已带一份等价 YAML，不必先装 kompose。

daemon **必须 1 副本**（SQLite）。PG/Redis/MinIO 多副本请用 Helm。

## Dockerfiles

| 文件 | 用途 |
|------|------|
| `docker/Dockerfile.daemon` | 多阶段构建 daemon，生产镜像仅含 dist + 运行时依赖 |
| `docker/Dockerfile.web` | 多阶段构建 Next.js standalone 输出，生产镜像约 200MB |

单独构建镜像：

```bash
# 在仓库根目录执行（build context 为根目录）
docker build -f deploy/docker/Dockerfile.daemon -t ppeng-daemon .
docker build -f deploy/docker/Dockerfile.web    -t ppeng-web .
```

## Helm Chart（Kubernetes）

```bash
# 安装
helm install ppeng ./deploy/helm/ppeng-agent-core \
  --set secret.rawAgentApiKey=<YOUR_KEY> \
  --set secret.rawAgentBaseUrl=<YOUR_BASE_URL> \
  --set secret.rawAgentModelName=<YOUR_MODEL>

# 升级
helm upgrade ppeng ./deploy/helm/ppeng-agent-core

# 卸载
helm uninstall ppeng
```

默认 values（`values.yaml`）使用 `ClusterIP` Service、5Gi PVC 存储 agent state。
生产环境建议用 Ingress 暴露 web service。

## 环境变量

| 变量 | 说明 | 默认值 |
|------|------|--------|
| `RAW_AGENT_STATE_DIR` | SQLite 和 trace 文件存储路径 | `.agent-state/` |
| `RAW_AGENT_DAEMON_HOST` | daemon 监听地址（容器内需设为 `0.0.0.0`） | `127.0.0.1` |
| `RAW_AGENT_DAEMON_PORT` | daemon 端口 | `37070` |
| `RAW_AGENT_BASE_URL` | 模型 API base URL | — |
| `RAW_AGENT_API_KEY` | 模型 API key | — |
| `RAW_AGENT_MODEL_NAME` | 模型名称 | — |
| `DAEMON_PROXY_TARGET` | web-console 代理到 daemon 的地址 | `http://daemon:37070` |

## 健康检查端点

- `GET /api/health` — 轻量存活检查，返回 `{ ok: true }`；优雅退出（drain）期间仍返回 `200`，用作 liveness。
- `GET /api/readiness` — 就绪检查：
  - `200 { ready: true, checks: {...} }`：stateDir 可写且 SQLite 可访问；
  - `400`：stateDir / SQLite 不可用；
  - `503 { ready: false, draining: true, shuttingDown: true }`：优雅退出一开始就立即返回，让 Service 摘流。

### 优雅退出与 K8s 滚动

| 变量 | 说明 | 默认 |
|------|------|------|
| `RAW_AGENT_SHUTDOWN_GRACE_MS` | 收到 SIGTERM 后等待在途 SSE/WS/请求 drain 的最长时间 | `5000`（K8s / Helm 清单设为 `25000`） |
| `RAW_AGENT_SHUTDOWN_PRE_DRAIN_MS` | readiness 变 503 后、开始关闭连接前的额外等待 | `0` |

- K8s 清单（`deploy/k8s/compose/daemon.yaml`、Helm chart）设置 `terminationGracePeriodSeconds: 45`，并配 `preStop: sleep 5`（Alpine 基础镜像，`/bin/sh -c "sleep 5"`），45s ≥ 5s preStop + 25s drain + 余量。
- daemon 使用 `ReadWriteOnce` PVC（`agent-state`）且 SQLite 为单写者，因此 Deployment 保持 `replicas: 1` + `strategy: Recreate`；**不要**在 RWO PVC 上使用 RollingUpdate（Multi-Attach 死锁 / 多进程并发写 SQLite）。Helm 在 `daemon.strategy` 为空时：`persistence.enabled` 且 `ReadWriteOnce` → `Recreate`，否则 `RollingUpdate`（`maxUnavailable: 0`、`maxSurge: 1`）。
- readinessProbe：`/api/readiness`，`periodSeconds: 5`、`failureThreshold: 2`；livenessProbe：`/api/health`。
