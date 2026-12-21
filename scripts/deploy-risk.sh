#!/usr/bin/env bash
# Installed separately from the images. Server updates never fetch or compile source.
set -euo pipefail
umask 077
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
export SF_RISK_CONFIG=${SF_RISK_CONFIG:-/etc/speedfaster/settings.json}
cd "$root"
if (( $# == 0 )); then set -- update; fi
exec python3 "$root/deploy/sf-risk/ops/deploy.py" "$@"
