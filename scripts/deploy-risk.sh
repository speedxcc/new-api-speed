#!/usr/bin/env bash
# Build exactly the selected branch. Do not change the running release until both images are ready.
set -euo pipefail
umask 077
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
export SF_RISK_CONFIG=${SF_RISK_CONFIG:-/etc/speedfaster/settings.json}
cd "$root"
cmd=${1:-update}
if (( $# > 1 )) && [[ "$cmd" != update || "$#" != 2 || "$2" != --local ]]; then
    echo "Unexpected options" >&2
    exit 2
fi
if [[ "$cmd" == "update" && "${2:-}" != "--local" ]]; then
    branch=$(python3 -c 'import json,os;print(json.load(open(os.environ["SF_RISK_CONFIG"]))["branch"])')
    git check-ref-format --branch "$branch" >/dev/null
    [[ $(git branch --show-current) == "$branch" ]] || { echo "Wrong branch" >&2; exit 1; }
    git diff --quiet && git diff --cached --quiet || { echo "Uncommitted changes" >&2; exit 1; }
    exec 9>"$SF_RISK_CONFIG.update.lock"
    flock -n 9 || { echo "Another update is running" >&2; exit 1; }
    git fetch --no-tags origin "refs/heads/$branch"
    git merge-base --is-ancestor HEAD FETCH_HEAD || { echo "Divergent history or shallow clone; refusing reset" >&2; exit 1; }
    git merge --ff-only FETCH_HEAD
fi
exec python3 "$root/deploy/sf-risk/ops/deploy.py" "$cmd"
