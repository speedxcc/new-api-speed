# SpeedFaster 单机联合更新

适配 2026-12-14 版 `newapi_xjh4/deploy.sh`。原脚本通过 GHCR 拉镜像。联合模式从配置的 Git 分支快进到新提交，使用同一 Git 快照分别构建 New API 和 sf-risk，在 sf-risk 镜像上运行测试，然后切换 New API、Guard、风控 worker 和内部 Nginx。Sub2API、MySQL、PostgreSQL、Redis 不参与重建。工具只支持单机、单个 New API 实例与单个 worker。

**本版只做了本地演练。下列命令是将来经授权上线时的操作说明。** 尚未推送的本地提交不能从 GitHub 获取。先确保受信任的服务端独立源码目录包含当前版本，远程 origin 指向正确仓库。自动更新会运行该分支的代码，分支写权限等同于部署权限。

## 首次准备

1. 保留现有应用目录 `/www/dk_project/dk_app/newapi/newapi_xjh4`，不要把它作为 Git 工作区。单独检出 `feature/sub2api-risk-control`，建议放在 `/opt/new-api-speed`。源码按本机设置的 Git 凭据读取。不接受分叉历史或未提交的跟踪文件。不要并行运行原更新任务、面板重建或 Watchtower。
2. 需要本机 Docker Unix socket、BuildKit、Compose v2、Git、Bash、Python 3.8+、flock、curl、tar 和 gzip。预先准备可信的 nginx:stable-alpine 镜像，建议在配置指定 digest。脚本会给代理镜像创建独立的本地版本标签。保留足够的镜像与备份空间。
3. 以同一系统用户从源码根目录执行 `bash scripts/deploy-risk.sh init`，生成权限为 0600 的 `/etc/speedfaster/settings.json`。用 `SF_RISK_CONFIG` 可指定其他绝对路径。配置目录应独占、不可由其他用户写入、位于所有 Git 工作区之外。初始化不会修改 Docker 或数据库。
4. 比照下表完成配置。进入原项目目录，用 `docker compose -f docker-compose.yml config --services` 核对服务名，用 `docker network ls` 核对网络。原项目须包含 new-api 和 mysql，已有容器运行中，且 mysql 容器内可使用 MYSQL_ROOT_PASSWORD 或 MYSQL_ROOT_PASSWORD_FILE。脚本不复制原文件中的数据库密码。不要输出完整 Compose 配置或环境变量。

| 配置 | 如何填写 |
| --- | --- |
| branch、project、compose、service | 受信任分支、现有 Compose 项目名、原 docker-compose.yml 绝对路径、new-api。示例路径来自用户的脚本 |
| app_network、sub_network | 现有 New API 网络及 Sub2API 与 PostgreSQL 共用的容器内网。可以相同。确保 risk、guard 和 sf-trace 未被其他实例占用 |
| sub_host、sub_port、pg_host、pg_port、pg_database | 内网 DNS、容器端口、实际 Sub2API 数据库名。避免与已有服务重名。New API 容器内监听 3000 |
| pg_container、pg_owner | 仅首次显式初始化视图时使用。要求对应 PostgreSQL 容器可以通过本地 socket 以有授权的角色运行 psql |
| channels、shared_user_id、shared_key_id | 允许计次的 New API 渠道数字 ID、Sub2API 共享用户和 Key 的数字 ID。不要填真实 Key 字符串 |
| operator、OPERATOR_PW | 专用 New API 普通管理员账号和密码，要求 role=10，支持密码验证。不得使用超级管理员或用户个人凭据 |
| SF_RISK_SECRET、READER_PW | init 随机生成。前者仅供 New API 和 worker 通信，后者仅供 PostgreSQL 的 risk_reader |
| SF_SUB_ADMIN_EMAIL、SF_SUB_ADMIN_PASSWORD | 可选，不填时关闭原生关键词的配置接口，已有检测不受影响。填写后 worker 可获得 Sub2API 管理员权限，需评估授权与网络隔离 |
| targets | 默认空，格式为 15:example,16:example2。只在完成核对后指定普通用户。已有策略先在页面移除旧目标再改文件 |
| health_url | 原脚本使用 http://127.0.0.1:3000/api/status。仅绑定内网时可设为空，仍会检测容器内 API |

内部网络使用 HTTP，限制网络成员，保持 8090、8091、8080 不发布到宿主机。Docker 管理员可读取容器环境。跨机部署需另行设计加密通信及凭据托管。

## 初始化和接入

从源码根目录依次执行。先检查环境，确认目标数据库已备份，决定是否需要建视图。

```bash
bash scripts/deploy-risk.sh plan
# 仅首次，且 PostgreSQL 中尚无 risk_reader 角色时执行
bash scripts/deploy-risk.sh init-db
# 校验原脚本版本，备份到私有目录，替换为小型分发入口
bash scripts/deploy-risk.sh attach
cd /www/dk_project/dk_app/newapi/newapi_xjh4
./deploy.sh install
```

init-db 在一个事务中创建只读角色和 sf_block_events 视图。已存在同名角色时会中止，不轮换密码。若 DBA 已经初始化，核对 deploy/sf-risk/events.sql、只读权限、凭据和两个审计表后跳过此步。install 会实际以 risk_reader 检查只读状态和视图。

attach 比较原脚本去掉密码赋值行后的内容指纹，版本不符会拒绝替换。原件保存于配置目录下 deployments/legacy-deploy.sh，包含旧凭据，不可上传。未安装联合版本或已回滚到原版本时可使用 `bash scripts/deploy-risk.sh detach` 撤销入口。旧凭据如有暴露请另行轮换。

## 首次业务接线

- 先确认共享 Sub2API 用户的原生自动封禁已关闭，启用审计日志。将 Sub2API 提示词审计的 OpenAI 兼容服务指向 http://guard:8090，模型 local-policy。原生关键词沿用原配置。
- 用一个测试渠道将 New API 的上游基址改为 http://sf-trace:8080，保留原地址以便撤回。代理只支持 /v1/ 和健康检查。不能通过把生产数据复制到仓库来配置渠道。
- 在本地隔离环境先验证正常与拦截请求、Request ID 和用户的唯一关联。线上切换前另行安排受控验证。初始化默认不自动封禁；Guard 和原生关键词仍可拦截请求。已有持久化策略优先于启动默认值。未配置 targets 时不处罚账号。
- 工具不直接修改生产渠道、审计开关、用户或订阅数据，也不自动重置数据库内容。上述接线与专用身份需单独确认。

## 日常操作

在原应用目录执行，无需再切换多个项目。

```bash
./deploy.sh                # 获取指定 Git 分支的最新代码，构建、备份、联合更新和检查
./deploy.sh status         # 服务、旧记录、联合版本和健康状态
./deploy.sh backup         # MySQL 与风控状态
./deploy.sh healthcheck    # 单独检查
./deploy.sh rollback       # 恢复前一组镜像和代理配置
```

- 现有 `restore <文件>` 仍仅恢复 MySQL，先备份当前数据库。该命令会写库。启用联合版本后不接受旧式 `deploy <tag>`，避免混用版本。历史 GHCR 部署仅在未进入联合管理时使用。不要用单独的 docker compose up 绕过版本覆盖文件。
- 默认不会上传备份。可在独立私有备份仓库、确认允许对外发送的前提下显式启用 SF_BACKUP_GIT=1，范围仅限 MySQL 的 sql.gz。数据库和风控备份各保留最近 14 份。不得把备份、密码、实际 settings.json 或 SQLite 数据放进源码 Git。
- 版本覆盖文件在配置目录下 deployments/<版本>/overlay.json，实际密钥在运行时解析。风控卷 sfpolicy 和 sfstate 保留现有规则、计次和到期时间。更新和回滚不会删除这些卷。备份目录 deployments/backups 存放在线 SQLite 快照及策略 JSON。恢复风控快照前需停掉 worker、核实账号处置与持久化状态一致，避免重放旧事件。镜像回滚不回滚 Git 工作区、MySQL、应用迁移、Sub2API 配置或封禁记录。
- 健康检查失败自动尝试恢复上一版。若中断后存在 pending.json，先检查现场，再执行 rollback。回滚到首次安装前必须先恢复原渠道及原审计配置，避免请求继续指向停止的代理。自动恢复失败时保留现场并人工复核。切换可能短暂中断流量，不承诺无中断发布。不要清理仍在使用的回滚镜像。

## 本地验证

在仓库根目录运行 `python3 -B deploy/sf-risk/ops/test_deploy.py` 做离线检查。风控单元测试在 `deploy/sf-risk` 下执行 `node --test`，或运行临时容器并为 /tmp 提供可写 tmpfs。正式运行的 worker 根文件系统为只读。

本次演练使用独立的本地 Git 远端、Docker Compose 项目、合成数据、真实 MySQL 和 PostgreSQL，模拟上游健康检查与 Request ID 回显。另在原本地联调栈使用 Sub2API 0.2.30 和模拟模型做请求回归。没有对生产网络、实际数据库、真实凭据、远程备份推送或外部模型进行演练。
