#!/usr/bin/env bash
# ============================================================================
# 上游同步第一步:fetch 上游 → 建合并分支 → 尝试 merge(rerere 自动重放)
#
# 用法: scripts/upstream_sync.sh [基线分支]   # 默认当前分支
# 环境变量:
#   UPSTREAM_REMOTE  上游远程(默认 origin = QuantumNous/new-api)
#   UPSTREAM_BRANCH  上游分支(默认 main)
#
# 退出码:
#   0  合并干净,可直接进入测试
#   2  有冲突,merge 保持进行中(不要 git merge --abort!),由 agent 逐文件解决
#   3  已与上游同步,无需合并
#   1  其他错误
# ============================================================================
set -euo pipefail

UPSTREAM_REMOTE="${UPSTREAM_REMOTE:-origin}"
UPSTREAM_BRANCH="${UPSTREAM_BRANCH:-main}"
BASE_BRANCH="${1:-$(git branch --show-current)}"
DATE_TAG="$(date +%Y%m%d)"

if [ -z "$BASE_BRANCH" ]; then
  echo "ERROR: 不在任何分支上" >&2
  exit 1
fi
if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "ERROR: 工作区有未提交改动,先提交或暂存(git stash)再同步" >&2
  exit 1
fi

# rerere:同款冲突的既有解法自动重放,重复合并越用越顺
git config rerere.enabled true

echo "=== 1. 拉取上游 $UPSTREAM_REMOTE/$UPSTREAM_BRANCH ==="
git fetch "$UPSTREAM_REMOTE" "$UPSTREAM_BRANCH"

BASE="$(git merge-base "HEAD" "$UPSTREAM_REMOTE/$UPSTREAM_BRANCH")"
UP="$(git rev-parse "$UPSTREAM_REMOTE/$UPSTREAM_BRANCH")"
if [ "$BASE" = "$UP" ]; then
  echo "SYNCED: $BASE_BRANCH 已包含上游全部提交,无需合并"
  exit 3
fi

COUNT="$(git rev-list --count "HEAD..$UPSTREAM_REMOTE/$UPSTREAM_BRANCH")"
echo "上游领先 $COUNT 个提交"

echo "=== 2. 创建合并分支(基线: $BASE_BRANCH) ==="
MERGE_BRANCH="merge-upstream-$DATE_TAG"
SUFFIX=1
while git show-ref --verify --quiet "refs/heads/$MERGE_BRANCH"; do
  SUFFIX=$((SUFFIX + 1))
  MERGE_BRANCH="merge-upstream-$DATE_TAG-$SUFFIX"
done
git switch -c "$MERGE_BRANCH" "$BASE_BRANCH"

echo "=== 3. 合并(分支: $MERGE_BRANCH) ==="
if git merge "$UPSTREAM_REMOTE/$UPSTREAM_BRANCH" --no-edit; then
  echo "CLEAN: 合并完成,无冲突"
  echo "MERGE_BRANCH=$MERGE_BRANCH"
  exit 0
fi

# 有冲突:保持 merge 进行中,列出待解决文件,交由 agent 处理
echo
echo "CONFLICT: 以下文件待解决:"
git diff --name-only --diff-filter=U | sed 's/^/  /'
echo
echo "rerere 状态(已自动重放的解法):"
git rerere status 2>/dev/null | sed 's/^/  /' || true
echo
echo "MERGE_BRANCH=$MERGE_BRANCH"
echo "注意:不要执行 git merge --abort,冲突由 agent 在工作区逐文件解决。"
exit 2
