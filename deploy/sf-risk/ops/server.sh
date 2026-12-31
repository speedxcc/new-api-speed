#!/bin/bash
# Integrated entry for newapi_xjh4. Installed via deploy-risk.sh attach.
set -euo pipefail
umask 077
: "${SF_RISK_CONFIG:?Run the installed deploy.sh or scripts/deploy-risk.sh}"
SF_REPO="${SF_REPO:-$(cd "$(dirname "$0")/../../.." && pwd -P)}"
COMPOSE_FILE=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["compose"])' "$SF_RISK_CONFIG")
PROJECT=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["project"])' "$SF_RISK_CONFIG")
APP_DIR=$(dirname "$COMPOSE_FILE")
STATE_DIR=$(dirname "$SF_RISK_CONFIG")/deployments
REGISTRY_IMAGE="ghcr.io/speedxcc/new-api-speed"   # 二开镜像
LOCAL_IMAGE="calciumion/new-api:latest"           # compose 引用的镜像名
MYSQL_DB="new-api"
BACKUP_DIR="$APP_DIR/backups"
STATE_FILE="$APP_DIR/.deploy_state"
HEALTH_URL="http://127.0.0.1:3000/api/status"
HEALTH_TIMEOUT=180
KEEP_BACKUPS=14

cd "$APP_DIR"

log() { echo "[$(date '+%F %T')] $*" >&2; }   # 输出stderr,避免污染命令替换捕获的路径
die() { log "ERROR: $*"; exit 1; }
dc()  { docker compose -p "$PROJECT" -f "$COMPOSE_FILE" "$@"; }

# Read MySQL's existing container secret without putting it on the host command line.
mysql_client=(docker compose -p "$PROJECT" -f "$COMPOSE_FILE" exec -T mysql sh -ec '
        if [ -n "${MYSQL_ROOT_PASSWORD_FILE:-}" ]; then
            MYSQL_ROOT_PASSWORD=$(cat "$MYSQL_ROOT_PASSWORD_FILE")
        fi
        export MYSQL_PWD="${MYSQL_ROOT_PASSWORD:?No MySQL root password in container}"
        exec "$@"
    ' mysql-client)
mysql_exec() { "${mysql_client[@]}" "$@"; }

# ---------- 数据库备份 ----------
db_backup() {
    local f
    f=$(python3 -IB "$SF_REPO/deploy/sf-risk/ops/mysql_snapshot.py" "$BACKUP_DIR" "$KEEP_BACKUPS" \
        "${mysql_client[@]}" mysqldump -uroot --no-tablespaces --single-transaction \
        --routines --triggers --events "$MYSQL_DB") || die "数据库备份失败"
    log "备份完成 ($(du -h "$f" | cut -f1))"
    if [[ "${SF_BACKUP_GIT:-0}" == 1 ]]; then git_push_backup; fi
    echo "$f"
}

# ---------- 备份上传 git(可选) ----------
# 仅显式开启 SF_BACKUP_GIT=1 时执行，单独维护私有备份仓库
#   cd /www/dk_project/dk_app/newapi/newapi_xjh4/backups
#   git init -b main
#   git remote add origin git@github.com:<你的用户名>/<私有备份仓库>.git
#   git add -A && git commit -m "init" && git push -u origin main
# 注意:备份含用户/令牌/渠道key等敏感数据,必须使用私有仓库
git_push_backup() {
    [ -d "$BACKUP_DIR/.git" ] || return 0
    git -C "$BACKUP_DIR" remote get-url origin >/dev/null 2>&1 || return 0
    git -C "$BACKUP_DIR" add -- "*.sql.gz" 2>/dev/null || return 0
    git -C "$BACKUP_DIR" \
        -c user.name="deploy-bot" -c user.email="deploy@localhost" \
        commit -m "db backup $(date '+%F_%T')" >/dev/null 2>&1 || return 0
    if git -C "$BACKUP_DIR" push origin HEAD:main >/dev/null 2>&1; then
        log "备份已推送到 git 远程仓库"
    else
        log "警告: 备份推送 git 失败(本地备份不受影响)"
    fi
}

# ---------- 当前运行的镜像 ID ----------
current_image_id() {
    local q
    q=$(dc ps -q new-api 2>/dev/null || true)
    [ -n "$q" ] && docker inspect --format '{{.Image}}' "$q" 2>/dev/null || echo ""
}

# ---------- 健康检查 ----------
wait_healthy() {
    log "等待服务健康检查 ..."
    local i=0
    while [ "$i" -lt "$HEALTH_TIMEOUT" ]; do
        if curl -sf --max-time 5 "$HEALTH_URL" 2>/dev/null | grep -q '"success": *true'; then
            log "服务健康 OK"
            return 0
        fi
        sleep 5; i=$((i + 5))
    done
    return 1
}

# ---------- 部署 ----------
do_deploy() {
    local tag="${1:-latest}"
    local prev_id prev_backup new_id
    prev_id=$(current_image_id)
    [ -n "$prev_id" ] || die "当前 new-api 容器未运行,无法确定回滚点"

    prev_backup=$(db_backup)

    log "拉取镜像 ${REGISTRY_IMAGE}:${tag}"
    docker pull "${REGISTRY_IMAGE}:${tag}" || die "拉取镜像失败"
    new_id=$(docker inspect --format '{{.Id}}' "${REGISTRY_IMAGE}:${tag}")

    docker tag "${REGISTRY_IMAGE}:${tag}" "$LOCAL_IMAGE"
    log "重建容器 ..."
    dc up -d --no-deps new-api

    if wait_healthy; then
        echo "$(date +%Y%m%d_%H%M%S_%N) deploy $tag $new_id $prev_id $prev_backup" >> "$STATE_FILE"
        log "部署成功: $tag"
        log "回滚点(上一版镜像): $prev_id"
    else
        log "健康检查失败! 自动回滚 ..."
        do_rollback_image "$prev_id"
        die "部署失败,已回滚到上一版本"
    fi
}

# ---------- 回滚镜像 ----------
do_rollback_image() {
    local target="$1"
    docker tag "$target" "$LOCAL_IMAGE"
    dc up -d --no-deps new-api
    wait_healthy || die "回滚后健康检查仍失败,请人工检查!"
    log "已回滚镜像 -> $target"
}

do_rollback() {
    local line ts _tag tag new_id prev_id db
    line=$(grep ' deploy ' "$STATE_FILE" 2>/dev/null | tail -1 || true)
    [ -n "$line" ] || die "没有可回滚的部署记录"
    read -r ts _tag tag new_id prev_id db <<< "$line"
    log "最近一次部署: $tag @ $ts"
    docker image inspect "$prev_id" >/dev/null 2>&1 \
        || die "上一版镜像已不在本地: $prev_id"
    db_backup >/dev/null        # 回滚前也备份一次现场
    do_rollback_image "$prev_id"
    sed -i "\|${line}|d" "$STATE_FILE"   # 弹出该记录,支持连续回滚
    log "如需同时回滚数据库: $0 restore $db"
}

# ---------- 恢复数据库 ----------
do_restore() {
    local f="$1"
    [ -f "$f" ] && [ ! -L "$f" ] || die "需要普通备份文件"
    # Share the Python deployer's lock for the entire snapshot and import.
    mkdir -p "$STATE_DIR"
    exec 9>> "$STATE_DIR/lock"
    python3 -c 'import fcntl; fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)' || die "部署或备份任务正在运行"
    [ ! -e "$STATE_DIR/pending.json" ] || die "存在未完成的部署"
    if [[ "$STATE_DIR" == /etc/speedfaster/deployments ]]; then
        local release=/var/lib/speedfaster-release
        [[ ! -e "$release/transaction.json" && ! -e "$release/ops-update-pending" ]] || die "生产事务尚未完成"
        [[ ! -e "$release/state.json" || -f "$release/paused" ]] || die "恢复前须暂停生产发布并排空写入"
    fi
    exec 8< "$f"
    gzip -t "$f" || die "损坏的备份"
    db_backup >/dev/null        # 恢复前先留一份现场
    log "恢复数据库 <- $f"
    gunzip -c <&8 | mysql_exec mysql -uroot "$MYSQL_DB" \
        || die "恢复失败"
    log "恢复完成,建议重启应用: dc up -d new-api"
}

do_status() {
    echo "== 容器 =="
    dc ps
    echo; echo "== 当前运行镜像 =="
    local id; id=$(current_image_id)
    [ -n "$id" ] && docker inspect --format 'ID: {{.Id}}  RepoTags: {{.RepoTags}}' "$id"
    echo; echo "== 最近部署记录(时间 tag 新镜像 旧镜像 数据库备份) =="
    tail -5 "$STATE_FILE" 2>/dev/null || echo "(无)"
    echo; echo "== 数据库备份(最近5份) =="
    ls -lht "$BACKUP_DIR"/*.sql.gz 2>/dev/null | sed -n '1,5p' || echo "(无)"
}


risk() { bash "$SF_REPO/scripts/deploy-risk.sh" "$@"; }
managed() {
    [[ -e "$STATE_DIR/pending.json" ]] || { [[ -e "$STATE_DIR/current.json" ]] &&
        python3 -c 'import json,sys;sys.exit(not bool(json.load(open(sys.argv[1]))["active"]))' "$STATE_DIR/current.json"; }
}
case "${1:-update}" in
    install|init-db|plan|healthcheck|backup|update) risk "$@" ;;
    mysql-backup) db_backup ;;
    status) do_status; risk plan; if managed; then risk healthcheck; fi ;;
    restore) [[ $# -eq 2 ]] || die "restore <file>"; do_restore "$2" ;;
    rollback)
        if managed; then risk "$@"
        elif [[ $# -eq 1 ]]; then do_rollback
        else die "No managed risk release"; fi ;;
    deploy)
        shift
        if managed; then
            risk update "$@"
        else
            do_deploy "$@"
        fi ;;
    *) die "deploy.sh [install [SHA] | update [risk] [SHA] | plan | backup | restore <file> | rollback [risk] | status | healthcheck]" ;;
esac
