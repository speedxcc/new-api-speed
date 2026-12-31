#!/usr/bin/env bash
# The new-api production stack is owned by sf-production-pull.timer.
# Keep this old entry point read-only, including when the puller is missing.
set -euo pipefail

puller=/opt/speedfaster/production-pull/production_pull.py
if [[ ${1:-} == --with-risk ]]; then
    shift
fi
if (( $# == 1 )); then
    case "$1" in
        status|healthcheck|preflight|check-tools)
            exec /usr/bin/python3 -B "$puller" "$1"
            ;;
    esac
fi

cat >&2 <<'HELP'
旧版单镜像更新已停用。请使用 develop → N100 验收 → main 晋级流程。
生产由 sf-production-pull.timer 按批准的双镜像摘要更新。
只读检查可使用 bash scripts/update-vps.sh status、healthcheck、preflight 或 check-tools。
独立部署及手动维护说明见 deploy/README.md。
HELP
exit 2
