#!/usr/bin/env bash
# ============================================================================
# 本地全量测试:推送前的最后一道门(与 CI fork-push-ci.yml 同口径)
#
# 后端: 四模块 vet + build + test(root/relaykit/tokenkit/pluginkit)
# 前端: bun install --frozen-lockfile + typecheck + vitest + rsbuild build
#
# 用法: scripts/run_full_checks.sh [--skip-frontend]
# 需要: go >= go.mod toolchain、bun 1.4.x
# 国内网络建议先: export GOPROXY=https://goproxy.cn,direct
# ============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
FAILED=()
SKIP_FRONTEND=false
[ "${1:-}" = "--skip-frontend" ] && SKIP_FRONTEND=true

step() { printf '\n\033[1;36m== %s ==\033[0m\n' "$*"; }
fail() { FAILED+=("$1"); printf '\033[1;31mFAILED: %s\033[0m\n' "$1"; }

# go:embed 需要 web/dist 存在
mkdir -p web/dist
touch web/dist/index.html

vet_build_test() { # $1=模块目录 $2=显示名
  local dir="$1" name="$2"
  step "vet $name"
  if (cd "$dir" && GOWORK=off go vet ./...); then :; else fail "vet $name"; return; fi
  step "build $name"
  if (cd "$dir" && GOWORK=off go build ./...); then :; else fail "build $name"; return; fi
  step "test $name"
  if [ "$dir" = "." ]; then
    local root_module pkgs
    root_module="$(GOWORK=off go list -m)"
    pkgs="$(GOWORK=off go list -e ./... | grep -vxF "$root_module" || true)"
    # shellcheck disable=SC2086
    GOWORK=off go test -count=1 $pkgs || { fail "test $name"; return; }
  else
    (cd "$dir" && GOWORK=off go test -count=1 ./...) || { fail "test $name"; return; }
  fi
}

vet_build_test "." "root"
vet_build_test relaykit relaykit
vet_build_test tokenkit tokenkit
vet_build_test pluginkit pluginkit

if [ "$SKIP_FRONTEND" = false ]; then
  step "frontend install"
  (cd web && bun install --frozen-lockfile) || fail "frontend install"
  step "frontend typecheck"
  (cd web && bun run typecheck) || fail "frontend typecheck"
  step "frontend test"
  (cd web && bun run test) || fail "frontend test"
  step "frontend build"
  (cd web && bun run build) || fail "frontend build"
fi

echo
if [ "${#FAILED[@]}" -eq 0 ]; then
  printf '\033[1;32mALL PASS: 全量检查通过\033[0m\n'
  exit 0
fi
printf '\033[1;31mFAILED (%d): %s\033[0m\n' "${#FAILED[@]}" "${FAILED[*]}"
exit 1
