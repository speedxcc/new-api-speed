# new-api 服务器部署

## SpeedFaster 生产站点

生产站点使用 [New API 和 sf-risk 联合部署](sf-risk/ops/README.md)。运维仓库的 [RELEASE.md](https://github.com/speedxcc/speedfaster-ops/blob/develop/RELEASE.md) 维护安装、暂停、核验、故障恢复和回滚步骤。

1. 业务仓库推送到 `develop` 后，Actions 对照最近成功候选计算累计变更，按需测试和构建。通过后发布开发候选，更新 `dev` 和 `risk-dev`。
2. N100 验证工具包、镜像和来源，更新测试栈。六项验收通过后自动上报并发起同仓 `develop → main` PR。
3. 负责人确认最新提交的验收结果、PR 检查和上一个生产基线后，选择 **Create a merge commit**。这会触发主干晋级，复用已验收的两个组件摘要，最后更新 `auto-approved`。
4. VPS 的 `sf-production-pull.timer` 复核来源和版本，备份后按需切换。查看 `sf-production-pull.service` 日志，确认 `Observed healthy` 或符合条件的 `Accepted without restart`，再核对实际容器。运维脚本另行安装。

旧的 `scripts/update-vps.sh` 只向已安装的生产拉取器转发以下只读命令。无参数、传标签、`poll` 或其他写操作都会报错退出。旧定时任务应停用。生产禁止同时使用 Watchtower 或用单镜像标签覆盖 Compose。

```bash
bash scripts/update-vps.sh status
bash scripts/update-vps.sh healthcheck
bash scripts/update-vps.sh preflight
bash scripts/update-vps.sh check-tools  # 需要新版运维拉取器
```

手动维护和回滚使用已安装的受管入口及对应的运维手册。原 `--with-risk` 的维护功能由 `scripts/deploy-risk.sh` 提供。生产操作前应先暂停轮询并检查事务和 pending。

## 独立部署参考（new-api + Watchtower 自动更新）

[旧版独立 Compose 示例](docker-compose.server.yml) 仅适用于单独运行 New API 的环境，不包含 Worker、双镜像核验或生产回滚保护。将文件放入独立目录，按需配置数据卷和端口。私有包使用 `docker login ghcr.io -u speedxcc` 交互登录，并按示例配置 Watchtower 的只读凭据挂载。

```bash
docker compose -f docker-compose.server.yml up -d
curl -fsS http://127.0.0.1:3000/api/status
docker logs -f watchtower
```

独立部署需要回退时，先停用该服务的 Watchtower 自动更新，核对数据迁移兼容性和备份，再将 `image` 固定到已验证的 `ghcr.io/speedxcc/new-api-speed@sha256:<应用摘要>`，只重建该服务。应用摘要取自旧候选的 `app.digest`。
