# SpeedFaster 双镜像联合更新

适配 2026-12-14 版 `newapi_xjh4/deploy.sh`。GitHub Actions 负责测试和编译。主机只拉镜像、做校验和备份、更新容器并检查健康状态。适用于 Linux amd64 单机、单个 New API 实例和单个风控 worker。

**当前只做本地演练。以下是将来发布并获得上线授权后的操作。** 工作流不含 SSH 或服务器部署步骤。推送开发分支会向 GHCR 发布开发镜像，请先检查两个包的可见性和 Actions 权限，已有公开包的新增标签也会公开。

## 镜像和版本

| 组件 | 来源 | 运行方式 |
| --- | --- | --- |
| New API | `ghcr.io/speedxcc/new-api-speed` | 通过渠道标签或完整提交号选择版本 |
| Guard、风控 worker | `ghcr.io/speedxcc/sf-risk` | 从 New API 标签读取风控镜像摘要，分别运行 `node guard.mjs`、`node worker.mjs` |
| sf-trace | 本机已准备的 Nginx 镜像 | 配置随部署工具分发，切换时保留原镜像 |
| Sub2API、MySQL、PostgreSQL、Redis | 已有服务 | 不重建 |

## 候选构建和生产审批

1. 推送 `feature/sub2api-risk-control` 或 `main` 后，Build GHCR candidate 运行前后端、部署和发布测试。先发布并测试风控镜像，再构建绑定风控摘要的 New API。按摘要拉取核对两者的来源、提交号及配对关系。失败可能留下 SHA 标签，只有成功的工作流及其清单可以作为候选依据。
2. 每次构建产生 `rc-运行ID-尝试次数`，同一候选的两个镜像共用这个标签和 `sha-完整提交号`。开发分支只移动 New API 的 `risk-dev`，主干只移动 `risk-staging`。工作流附件包括 `manifest-rc-…` 下的 candidate.json 和 `speedfaster-ops-rc-…` 工具包。记录两个 digest、源提交和候选编号，保存需要长期留档的附件。
3. 只有主干候选可以申请晋级。在预发布环境验收后，核对实际镜像摘要与该次构建摘要相同，检查数据库兼容性、备份、上个可回滚版本和审批范围。验收由负责人执行，当前未自动部署预发布环境。主干前移、候选重跑或附件过期时重新选择有效候选并验收。
4. **正式启用前**先让这两份工作流经代码审查进入默认分支，关闭旧版直接发布路径，限制主干写入及工作流修改权限。仓库 Settings → Environments 中配置 production，仅允许 main，建议开启 Required reviewers。单人团队可由仓库所有者确认，要求双人复核时另配审核人并禁止自批。环境名称本身不会强制额外审批。当前开发分支推送不改变这些远端设置。
5. 由 speedxcc 在 Actions → Approve and promote GHCR candidate → Run workflow 选择 main，填写 Run ID、Attempt 和 `APPROVE <40 位提交号>`。工作流核实所有者、主干、候选工作流路径、构建结果、当前提交、附件和镜像摘要。晋级任务引用 production 环境并再次校验。禁止重跑旧审批任务，需重新手动发起审批。
6. 晋级按摘要复制 New API 清单到 `risk-stable` 和兼容标签 `latest`，风控版本继续由 New API 内的摘要锁定。无重建、无 SSH。两个别名逐个写入，若中途失败先核对标签再处理，生产部署只认 risk-stable。启用前停用任何按 latest 自动更新生产的外部工具。生产部署仍需单独执行，镜像晋级不包含部署或数据库变更。

- 主机按摘要拉取风控镜像并核对两个镜像的完整提交号。摘要或版本异常会在切换前中止。SHA 标签仍可被有写权限的人重新发布，所以应限制仓库和包的写权限。部署记录 `images.json` 保存提交号、风控摘要及本机镜像 ID。版本回滚使用本地标签。
- 风控源码、Dockerfile、工作流、脱敏部署工具和规则模板都在同一 Git 仓库维护。部署工具通过工作流附件 `speedfaster-ops-<候选编号>` 单独交付。若以后变更脚本、代理模板或 SQL，需审核并另行更新工具包，破坏兼容性时同步提升工具版本。日常更新不执行远程下载的新脚本。
- 工作流使用仓库的 `GITHUB_TOKEN` 和 `packages: write`。如包已存在，确认该仓库对两个包都有写权限。私有包拉取需先在部署账号下使用有权读这两个包的 GitHub 账号登录 `docker login ghcr.io -u GITHUB用户名`，交互输入仅授予 `read:packages` 的个人访问令牌（classic）。不要将令牌放进命令、配置样例或仓库。参见 [GitHub Container Registry 文档](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)。

## 首次准备

1. 保留原应用目录 `/www/dk_project/dk_app/newapi/newapi_xjh4`。从受信任的成功任务下载对应提交的工具附件，解开外层 ZIP 后把 `speedfaster-ops.tar.gz` 解到独立目录（例如 `/opt/speedfaster-ops`），保留相对路径。检查脚本后进入该目录。不要并行运行原更新任务、面板重建或 Watchtower。
2. 需要本机 Docker Unix socket、Compose v2、Bash、Python 3.8+、curl、tar 和 gzip。仅在启用备份上传时需要 Git。预先准备可信的 nginx:stable-alpine 镜像，建议在配置指定 digest。保留足够的镜像与备份空间。
3. 以同一系统用户从工具包根目录执行 `bash scripts/deploy-risk.sh init`，生成权限为 0600 的 `/etc/speedfaster/settings.json`。用 `SF_RISK_CONFIG` 可指定其他绝对路径。配置目录应独占、不可由其他用户写入、位于所有 Git 工作区之外。初始化不会修改 Docker 或数据库。
4. 比照下表完成配置。进入原项目目录，用 `docker compose -f docker-compose.yml config --services` 核对服务名，用 `docker network ls` 核对网络。原项目须包含 new-api 和 mysql，已有容器运行中，且 mysql 容器内可使用 MYSQL_ROOT_PASSWORD 或 MYSQL_ROOT_PASSWORD_FILE。脚本不复制原文件中的数据库密码。不要输出完整 Compose 配置或环境变量。

| 配置 | 如何填写 |
| --- | --- |
| image_owner、release_channel | 默认 ghcr.io/speedxcc 和 risk-stable。开发环境显式选择 risk-dev，预发布选择 risk-staging。旧测试配置移除 branch，补齐这两项 |
| project、compose、service | 现有 Compose 项目名、原 docker-compose.yml 绝对路径、new-api。示例路径来自用户的脚本 |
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

从工具包根目录依次执行。先检查环境，确认目标数据库已备份，决定是否需要建视图。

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
./deploy.sh                # 按配置的渠道拉取、校验、备份并联合更新
./deploy.sh deploy "$SHA"  # 可选，SHA 为已发布的完整 40 位提交号
./deploy.sh status         # 服务、旧记录、联合版本和健康状态
./deploy.sh backup         # MySQL 与风控状态
./deploy.sh healthcheck    # 单独检查
./deploy.sh rollback       # 恢复前一组镜像和代理配置
```

- 现有 `restore <文件>` 仍仅恢复 MySQL，先备份当前数据库。该命令会写库。启用联合版本后仅接受完整提交号，不能指定 latest 或短标签。正式渠道指定 SHA 只核对已晋级版本，不能跳过审批。开发和预发布可按 SHA 选择测试版本。历史 GHCR 部署仅在未进入联合管理时使用。不要用单独的 docker compose up 绕过版本覆盖文件。
- 默认不会上传备份。可在独立私有备份仓库、确认允许对外发送的前提下显式启用 SF_BACKUP_GIT=1，范围仅限 MySQL 的 sql.gz。数据库和风控备份各保留最近 14 份。不得把备份、密码、实际 settings.json 或 SQLite 数据放进源码 Git。
- 版本覆盖文件在配置目录下 deployments/<版本>/overlay.json，实际密钥在运行时解析。风控卷 sfpolicy 和 sfstate 保留现有规则、计次和到期时间。更新和回滚不会删除这些卷。备份目录 deployments/backups 存放在线 SQLite 快照及策略 JSON。恢复风控快照前需停掉 worker、核实账号处置与持久化状态一致，避免重放旧事件。镜像回滚不回滚部署工具、MySQL、应用迁移、Sub2API 配置或封禁记录。
- 健康检查失败自动尝试恢复上一版。若中断后存在 pending.json，先检查现场，再执行 rollback。回滚到首次安装前必须先恢复原渠道及原审计配置，避免请求继续指向停止的代理。自动恢复失败时保留现场并人工复核。切换可能短暂中断流量，不承诺无中断发布。不要清理仍在使用的回滚镜像。

## 本地验证

在仓库根目录运行 `python3 -B deploy/sf-risk/ops/test_deploy.py` 做离线检查。风控单元测试在 `deploy/sf-risk` 下执行 `node --test`，或运行临时容器并为 /tmp 提供可写 tmpfs。正式运行的 worker 根文件系统为只读。

本地演练使用仅在回环地址监听的临时 Registry、独立 Docker Compose 项目、合成数据、真实 MySQL 和 PostgreSQL，以及模拟上游健康检查与 Request ID 回显。已验证双镜像更新、按 SHA 更新、拒绝错配和仓库暂停时的回滚。此前在原本地联调栈使用 Sub2API 0.2.30 和模拟模型做请求回归。未在 GitHub Actions 执行完整流水线，也未实测 GHCR 权限、生产网络、真实凭据或外部模型。
