# 服务器部署(new-api + Watchtower 自动更新)

New API、sf-guard、sf-risk 与内部 Nginx 联合更新见 [SpeedFaster 单机部署说明](sf-risk/ops/README.md)。启用联合更新时，请勿同时使用下方独立镜像更新任务。

配合仓库的 GitHub Actions(`release-ghcr.yml`)使用:main 分支一 push,
GHCR 自动产出 `:latest` + `:sha-<短哈希>` 镜像,服务器上的 Watchtower
每 5 分钟拉一次新镜像并自动重启 new-api 容器。

## 首次部署

```bash
# 1. 上服务器建目录,放入 docker-compose.server.yml
mkdir -p /opt/new-api && cd /opt/new-api
# (把 docker-compose.server.yml 传到这里)

# 2. 镜像私有时(GHCR package 未设 public)先登录:
#    需要一个有 read:packages 权限的 GitHub PAT
docker login ghcr.io -u speedxcc -p <GITHUB_PAT>

# 3. 启动(new-api + watchtower)
docker compose -f docker-compose.server.yml up -d

# 4. 验证
curl http://127.0.0.1:3000/api/status
docker logs -f watchtower   # 等它第一次检查镜像
```

## 日常更新(全自动)

本地流水线(`/sync-upstream` skill 或手动)push 到 main →
GitHub Actions 构建镜像推 GHCR → 服务器 Watchtower 5 分钟内自动拉取重启。
**服务器侧无需任何操作。**

## 回滚

每个镜像都带 `:sha-<7位哈希>` 标签,回滚 = 换回旧标签:

```bash
docker tag ghcr.io/speedxcc/new-api-speed:sha-abc1234 new-api-rollback
# 编辑 compose 把 image 换成 sha-abc1234 标签( Watchtower 对非 latest 标签不会自动更新)
docker compose -f docker-compose.server.yml up -d
```

恢复自动更新时把 image 改回 `:latest` 即可。

## 查看当前版本

```bash
docker inspect new-api --format '{{.Config.Image}} {{.Image}}'
# 或在 new-api 管理后台「系统设置→关于」看版本号
```

## 常见问题

- **Watchtower 不更新**:确认 new-api 容器带 `com.centurylinklabs.watchtower.enable=true` 标签,且 `WATCHTOWER_LABEL_ENABLE=true`;私有镜像还要挂载 `/root/.docker/config.json:/config.json:ro`。
- **拉镜像慢/失败**:GHCR 偶发限流,等下一轮(5 分钟)自动重试;`docker logs watchtower` 看原因。
- **数据安全**:sqlite 数据在 `./data` 目录,升级不动它;数据库迁移由 new-api 启动时自动完成。
