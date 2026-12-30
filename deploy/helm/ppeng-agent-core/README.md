# ppeng-agent-core Helm chart

Multi-replica daemon preset (optional): enable `postgresql` / `redis` / `minio` in values and merge `values-production-example.yaml`. Default `values.yaml` keeps **single PVC + single daemon** (backward compatible).

## First install

1. Apply SQL DDL once against Postgres when `DATABASE_URL` is set (the PG event buffer / skill registry are auto-enabled, or forced via `EVENT_BUFFER_PROVIDER=redis_postgres` / `SKILL_REGISTRY_PROVIDER=pg_redis`; without the tables the daemon warns and falls back to local):

   `packages/core/src/storage/migrations/pg/001_initial.sql`

2. **Local / legacy chart:** defaults need no extra services.

3. **Cloud stack:** `helm upgrade --install ppeng ./deploy/helm/ppeng-agent-core -n ppeng --create-namespace -f deploy/helm/ppeng-agent-core/values-production-example.yaml`

Explicit `RAW_AGENT_*_PROVIDER` values in `values-production-example.yaml` are optional overrides — see `doc/DEPLOYMENT.md` → 配置优先级与本地兜底.

Daemon reads `DATABASE_URL`, `REDIS_URL`, and `RAW_AGENT_S3_*` from `*-runtime-env` Secret when subsystems are enabled.

## GitOps / production notes

- Manage chart values in Git; inject secrets via your cluster secret store (SealedSecrets, External Secrets, etc.) rather than committing `runtime-secret` passwords.
- Schedule Postgres backups (logical `pg_dump` or operator); MinIO volume snapshots; Redis is cache-only by default.
- See `values-production-example.yaml` for a stricter starting overlay.

## Graceful drain & rollout strategy

- Daemon readiness (`GET /api/readiness`) returns `503 { ready: false, draining: true, shuttingDown: true }` as soon as graceful shutdown starts; `GET /api/health` stays `200` (liveness). The chart defaults give a drain budget of `daemon.terminationGracePeriodSeconds: 45` = `daemon.preStopSleepSeconds: 5` + `RAW_AGENT_SHUTDOWN_GRACE_MS: "25000"` + headroom.
- `daemon.strategy` is auto-selected when left empty: `Recreate` if `persistence.enabled` with `accessMode: ReadWriteOnce` (a RollingUpdate surge pod would hit Multi-Attach on the RWO PVC and would open the same SQLite files concurrently), otherwise `RollingUpdate` with `maxUnavailable: 0`, `maxSurge: 1`. Set `daemon.strategy` explicitly to override.
- Sessions still reside in SQLite (a per-pod `emptyDir` when `persistence.enabled: false`). Multi-replica cloud setups therefore need session affinity until PG session migration (Phase 2).
- Probe timings are tunable via `daemon.livenessProbe` / `daemon.readinessProbe`; set `daemon.preStopSleepSeconds: 0` to drop the preStop hook.
