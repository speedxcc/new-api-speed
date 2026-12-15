#!/usr/bin/env bash
# ============================================================================
# 本地全量测试:推送前的最后一道门(与 CI fork-reusable-tests.yml 同口径)
#
# 后端: 优先在 Linux 容器(golang:1.26)里跑 make test —— 与 CI 完全同环境,
#       规避 Windows 本地跑 go test 的平台差异(如 sqlite 句柄导致 TempDir
#       清理失败)。Docker 不可用时回退到宿主机原生 go。
# 前端: bun install --frozen-lockfile + typecheck + vitest + rsbuild build
#
# 用法: scripts/run_full_checks.sh [--skip-frontend]
# 需要: go >= go.mod toolchain、bun 1.4.x、Docker(可选,推荐)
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

# go:embed 需要 web/dist 存在(前端部分稍后真正构建)
mkdir -p web/dist
touch web/dist/index.html

run_backend_container() {
  step "backend(容器 golang:1.26,与 CI 同环境)"
  # 注意:-w //repo 双斜杠防止 Git Bash(MSYS)把 /repo 转成本地 Windows 路径;
  # Linux 下 //repo 等价 /repo,两种环境通用
  docker run --rm \
    -v "$ROOT":/repo -w //repo \
    -v new-api-go-mod-cache:/go/pkg/mod \
    -e GOWORK=off -e GOPROXY="${GOPROXY:-https://goproxy.cn,direct}" \
    golang:1.26 make test
}

vet_build_native() {
  local dir="$1" name="$2"
  step "vet $name"
  (cd "$dir" && GOWORK=off go vet ./...) || { fail "vet $name"; return; }
  step "build $name"
  (cd "$dir" && GOWORK=off go build ./...) || { fail "build $name"; return; }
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

run_backend_native() {
  printf '\033[1;33m提示: Docker 不可用,回退宿主机原生 go。'\
'Windows 上 router 包可能因 sqlite 句柄导致 TempDir 清理失败(平台噪音)。\033[0m\n'
  vet_build_native "." "root"
  vet_build_native relaykit relaykit
  vet_build_native tokenkit tokenkit
  vet_build_native pluginkit pluginkit
}

if docker info >/dev/null 2>&1; then
  run_backend_container || fail "backend(make test in container)"
else
  run_backend_native
fi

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
