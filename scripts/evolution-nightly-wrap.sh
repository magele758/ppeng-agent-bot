#!/usr/bin/env bash
# evolution-nightly-wrap.sh — 手动或定时单次运行 evolution CLI
# 可选环境变量：EVOLUTION_PM2_EVOLUTION_ARGS、EVOLUTION_PM2_TIMEOUT。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

run_payload() {
  # shellcheck disable=SC1091
  source "$ROOT/scripts/evolution/refuse-if-hidden.sh"
  evolution_refuse_if_hidden "$ROOT"

  [[ -f .env ]] && set -a && source .env && set +a

  export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

  if [[ -z "${EVOLUTION_PM2_EVOLUTION_ARGS:-}" ]]; then
    pnpm run evolution --pipeline-build --learn --agent cursor --review codex --concurrency 5 --items 200
  else
    # shellcheck disable=SC2086
    pnpm run evolution ${EVOLUTION_PM2_EVOLUTION_ARGS}
  fi
}

if [[ "${1:-}" == "--__internal_after_timeout__" ]]; then
  shift
  run_payload
  exit 0
fi

if [[ -n "${EVOLUTION_PM2_TIMEOUT:-}" ]]; then
  if command -v gtimeout >/dev/null 2>&1; then
    exec gtimeout "$EVOLUTION_PM2_TIMEOUT" "$0" --__internal_after_timeout__
  fi
  if command -v timeout >/dev/null 2>&1; then
    exec timeout "$EVOLUTION_PM2_TIMEOUT" "$0" --__internal_after_timeout__
  fi
  echo "[evolution-nightly-wrap] EVOLUTION_PM2_TIMEOUT 已设置但未找到 timeout/gtimeout，将不设上限运行。" >&2
fi

run_payload
