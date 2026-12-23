# SpeedFaster 双镜像联合更新

适配 2026-12-14 版 `newapi_xjh4/deploy.sh`。GitHub Actions 负责测试和编译。主机只拉镜像、做校验和备份、更新容器并检查健康状态。适用于 Linux amd64 单机、单个 New API 实例和单个风控 worker。

**当前只做本地演练。以下是将来发布并获得上线授权后的操作。** 工作流不含 SSH 或服务器部署步骤。推送开发分支会向 GHCR 发布开发镜像，请先检查两个包的可见性和 Actions 权限，已有公开包的新增标签也会公开。

## 组件和版本清单 v2

| 组件 | 来源 | 部署方式 |
| --- | --- | --- |
| New API | `ghcr.io/speedxcc/new-api-speed`，仓库根 Dockerfile | 按清单 app.digest 选择已验证的镜像 |
| Worker | `ghcr.io/speedxcc/sf-risk`，[独立模块](../../../services/sf-risk/) | 按 risk.digest 选择镜像，只启动 worker.mjs |
| 追踪 | New API 渠道额外设置 | HTTP 转发时内置生成 32 位十六进制 ID，保留独立的前台请求号 |
| Sub2API、MySQL、PostgreSQL、Redis | 已有服务 | 不重建 |

### 什么时候重新构建

| 相对同分支上次成功候选的差异 | 应用镜像 | 风控镜像 |
| --- | --- | --- |
| 首次、旧版清单、无可用基线、手动运行、契约或共享接口改变、未知路径 | 构建 | 构建 |
| 仅 `services/sf-risk` 的内部实现 | 复用 | 构建 |
| 仅 New API 业务或前端 | 构建 | 复用 |
| 仅部署脚本、部署配置 | 复用 | 复用，重新交付工具包 |
| 只有 docs/ 或 README.md 且已有基线 | 跳过 | 跳过 |

脚本取最近十次成功运行中同一来源、仍为当前祖先且有有效清单的基线。比较完整 Git 差异，含删除及中间失败的提交。涉及双方的路径（例如 admin.mjs、gateway.mjs、controller/risk_center.go、router/api-router.go）保守地全量构建。手动运行可强制重建以更新基础依赖。

### 清单、审批和兼容性

候选保存于 Actions 的 candidate.json。去掉最外层的 index 字段后，同一份清单也放在 New API 候选 OCI 索引的 `io.speedfaster.release` 注解中。index 是该索引的 digest。渠道只移动一个索引，主机读取一次后凭清单内各自的 digest 拉取两个独立镜像。请保留被引用的原始 build 标签和摘要，清理镜像前核对历史引用。

- sha 代表整次发布的 Git 提交。app.revision 和 risk.revision 代表各自实际构建的提交，可以不同。组件版本由完整提交号和镜像摘要标识。
- [contract.json](contract.json) 定义 API、风险状态格式与部署协议版本。脚本对照两个镜像的来源、组件类型、提交、接口和工具版本检查，另核对风控状态版本。版本要求严格相等。新增不兼容变更必须更新契约和对应的迁移、恢复方案。工具不会自动迁移持久化状态格式。
- 变更主应用时执行 Go 和前端全量测试。每份候选均检查发布脚本、部署脚本、风控单测，并用两个实际选中的镜像进行网络隔离的接口冒烟测试。测试使用一次性 SQLite、临时登录账号和内存风控回调，覆盖报告与当前用户告警。上游、计费和真实处罚另行验收。

## 候选构建和生产审批

1. 推送 `develop` 或 `main` 后，Build GHCR candidate 先计算需要构建的组件，测试通过后组合清单。失败可能留下临时标签，只使用成功任务的清单。
2. 每次构建产生 `rc-运行ID-尝试次数`，同一候选的两个镜像共用这个标签和 `sha-完整提交号`。开发分支发布 New API 索引到 `dev` 和兼容标签 `risk-dev`，主干发布到 `staging` 和 `risk-staging`。同组标签应指向同一个索引摘要。工作流附件包括 `manifest-rc-…` 下的 candidate.json 和 `speedfaster-ops-rc-…` 工具包。记录两个 digest、源提交和候选编号，保存需要长期留档的附件。
3. 只有主干候选可以申请晋级。在预发布环境验收后，核对实际镜像摘要与该次构建摘要相同，检查数据库兼容性、备份、上个可回滚版本和审批范围。验收由负责人执行，当前未自动部署预发布环境。主干前移、候选重跑或附件过期时重新选择有效候选并验收。
4. **正式启用前**先让这两份工作流经代码审查进入默认分支，关闭旧版直接发布路径，限制主干写入及工作流修改权限。仓库 Settings → Environments 中配置 production，仅允许 main，建议开启 Required reviewers。单人团队可由仓库所有者确认，要求双人复核时另配审核人并禁止自批。环境名称本身不会强制额外审批。当前开发分支推送不改变这些远端设置。
5. 由 speedxcc 在 Actions → Approve and promote GHCR candidate → Run workflow 选择 main，填写 Run ID、Attempt 和 `APPROVE <40 位提交号>`。工作流核实所有者、主干、候选工作流路径、构建结果、当前提交、附件和镜像摘要。晋级任务引用 production 环境并再次校验。禁止重跑旧审批任务，需重新手动发起审批。
6. 晋级按摘要复制 New API 清单到 `stable`、兼容标签 `risk-stable` 和 `latest`，风控版本由同一 OCI 清单的 risk.digest 锁定。无重建、无 SSH。标签更新可能部分成功，遇到异常先核对各标签摘要。新生产配置只读取 stable，过渡期原配置可继续读取 risk-stable。启用前停用任何按 latest 自动更新生产的外部工具。生产部署仍需单独执行，镜像晋级不包含部署或数据库变更。

- 主机按摘要拉取变化的镜像，并分别核对它们的源提交。摘要或版本异常会在切换前中止。SHA 标签仍可被有写权限的人重新发布，所以应限制仓库和包的写权限。部署记录 `images.json` 保存提交号、风控摘要及本机镜像 ID。版本回滚使用本地标签。
- 风控源码、Dockerfile、工作流、脱敏部署工具和处罚配置模板都在同一 Git 仓库维护。部署工具通过工作流附件 `speedfaster-ops-<候选编号>` 单独交付。若以后变更脚本、部署配置或 SQL，需审核并另行更新工具包，破坏兼容性时同步提升工具版本。日常更新不执行远程下载的新脚本。
- 工作流使用仓库的 `GITHUB_TOKEN` 和 `packages: write`。如包已存在，确认该仓库对两个包都有写权限。私有包拉取需先在部署账号下使用有权读这两个包的 GitHub 账号登录 `docker login ghcr.io -u GITHUB用户名`，交互输入仅授予 `read:packages` 的个人访问令牌（classic）。不要将令牌放进命令、配置样例或仓库。参见 [GitHub Container Registry 文档](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)。

## 分支和标签迁移

- 日常集成分支为 `develop`，临时功能分支合入后触发。保留 `feature/sub2api-risk-control` 作为历史基线，停止向它推送。旧分支自身仍有旧工作流，继续推送可能覆盖兼容标签。上游合并分支独立执行测试。
- N100 先暂停自动更新，备份配置、工具与当前版本，更新部署工具、运维中心及其 n100 目录内的更新器。设置 release_channel 为 dev。验证候选来源为 develop 后恢复自动更新。新工具允许旧分支已安装的直连组合联合回滚。旧分支标签不能作为新候选，首次跨分支必须联合更新。
- 兼容别名只兼容标签名称。旧更新器绑定旧 Git 分支，需一并更新。main 未接收此改动前继续沿用此前的发布规则。staging 和 stable 将在对应主干构建与正式审批后分别产生。没有任何通过 dev 写入生产标签的路径。

## 首次准备

1. 保留原应用目录 `/www/dk_project/dk_app/newapi/newapi_xjh4`。从受信任的成功任务下载对应提交的工具附件，解开外层 ZIP 后把 `speedfaster-ops.tar.gz` 解到独立目录（例如 `/opt/speedfaster-ops`），保留相对路径。检查脚本后进入该目录。不要并行运行原更新任务、面板重建或 Watchtower。
2. 需要本机 Docker Unix socket、Compose v2、Docker Buildx（需要 imagetools inspect --raw）、Bash、Python 3.8+、curl、tar 和 gzip。仅在启用备份上传时需要 Git。保留足够的镜像与备份空间。
3. 以同一系统用户从工具包根目录执行 `bash scripts/deploy-risk.sh init`，生成权限为 0600 的 `/etc/speedfaster/settings.json`。用 `SF_RISK_CONFIG` 可指定其他绝对路径。配置目录应独占、不可由其他用户写入、位于所有 Git 工作区之外。初始化不会修改 Docker 或数据库。
4. 比照下表完成配置。进入原项目目录，用 `docker compose -f docker-compose.yml config --services` 核对服务名，用 `docker network ls` 核对网络。原项目须包含 new-api 和 mysql，已有容器运行中，且 mysql 容器内可使用 MYSQL_ROOT_PASSWORD 或 MYSQL_ROOT_PASSWORD_FILE。脚本不复制原文件中的数据库密码。不要输出完整 Compose 配置或环境变量。

| 配置 | 如何填写 |
| --- | --- |
| image_owner、release_channel | 默认 ghcr.io/speedxcc 和 stable。开发环境显式选择 dev，预发布选择 staging。旧标签 risk-dev、risk-staging、risk-stable 仍可读取。旧测试配置移除 branch，补齐这两项 |
| project、compose、service | 现有 Compose 项目名、原 docker-compose.yml 绝对路径、new-api。示例路径来自用户的脚本 |
| app_network、sub_network | 现有 New API 网络及 Sub2API 与 PostgreSQL 共用的容器内网。可以相同。确保 risk 未被其他实例占用 |
| sub_host、sub_port、pg_host、pg_port、pg_database | 内网 DNS、容器端口、实际 Sub2API 数据库名。避免与已有服务重名。New API 容器内监听 3000 |
| pg_container、pg_owner | 仅首次显式初始化视图时使用。要求对应 PostgreSQL 容器可以通过本地 socket 以有授权的角色运行 psql |
| key_routes | 按 Sub2API 用户和 Key 的数字 ID 绑定可计次的 New API 渠道，示例见下文。只填写数字 ID |
| channels、shared_user_id、shared_key_id | 保留旧版单 Key 配置。使用 key_routes 时删除这三个字段，或保留默认空数组和两个零值 |
| operator、OPERATOR_PW | 专用 New API 普通管理员账号和密码，要求 role=10，支持密码验证。不得使用超级管理员或用户个人凭据 |
| SF_RISK_SECRET、READER_PW | init 随机生成。前者仅供 New API 和 worker 通信，后者仅供 PostgreSQL 的 risk_reader |
| targets | 默认空，格式为 15:example,16:example2。只在完成核对后指定普通用户。已有策略先在页面移除旧目标再改文件 |
| health_url | 原脚本使用 http://127.0.0.1:3000/api/status。仅绑定内网时可设为空，仍会检测容器内 API |

内部网络使用 HTTP，限制网络成员，保持 8091、8080 不发布到宿主机。Docker 管理员可读取容器环境。跨机部署需另行设计加密通信及凭据托管。

## 多 Key 计次

在私有 settings.json 中添加以下字段。示例全部使用虚构 ID。

```json
{
  "key_routes": [
    {"user_id": 2, "key_id": 11, "channels": [5, 7]},
    {"user_id": 2, "key_id": 12, "channels": [7]},
    {"user_id": 3, "key_id": 13, "channels": [9]}
  ]
}
```

- 每把 Key 只列一次。一个 Key 可服务多个渠道，同一渠道也可以接收多把 Key。不同上游用户可分别配置。所有 ID 必须为正的安全整数。配置只保存 ID，不填写任何密钥明文。
- 工具生成 worker 的 SF_KEY_ROUTES JSON 环境变量。手写 Compose 时直接使用相同数组的 JSON 字符串，删除 CHANNELS、SHARED_USER_ID 和 SHARED_KEY_ID。保留单个 worker 与同一份 SQLite，按 New API 用户累积次数，计次、目标白名单与自动封禁开关相互独立。
- 只查询绑定的用户和 Key 组合。按 Request ID 查到唯一日志后，再检查渠道、时间和模型。未绑定的组合不入队，错配不处罚。重启和重试保留原渠道快照，配置改变后只允许新旧渠道的交集。旧版待匹配事件缺少来源，不会自动处罚。回滚旧镜像期间不会消费新版待匹配事件。
- 先更新部署工具，核对目标候选，再使用 `./deploy.sh update risk`。需要当前应用与候选应用一致。只修改映射也会重载风控服务，部署前会验证镜像支持多 Key。多 Key 切换建议先关闭自动处罚，逐条验证再开启。单独回滚风控时同时恢复上一次部署的映射，私有配置不会被覆盖，下次更新前请同步核对。新 Key 接入前的历史事件不保证补录。
- 不需要修改已有 sf_block_events 视图。SQLite 新增独立的 event_routes 表。管理中心的事件响应不返回上游用户 ID 或 Key ID。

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

init-db 在一个事务中创建只读角色和 sf_block_events 视图。已存在同名角色时会中止，不轮换密码。若 DBA 已经初始化，核对 [events.sql](../events.sql)、只读权限和凭据，确认视图只依赖原生审计表 `content_moderation_logs` 后跳过此步。install 会实际以 risk_reader 检查只读状态和视图。

attach 比较原脚本去掉密码赋值行后的内容指纹，版本不符会拒绝替换。原件保存于配置目录下 deployments/legacy-deploy.sh，包含旧凭据，不可上传。未安装联合版本或已回滚到原版本时可使用 `bash scripts/deploy-risk.sh detach` 撤销入口。旧凭据如有暴露请另行轮换。

## 从代理模式迁移到直连

1. 暂停旧版自动更新。在内网核实 New API 可以直接访问 Sub2API。分离的 Docker 网络需预先配置可达的内网地址，Worker 跨网不会自动给 New API 提供路由。
2. 将原先使用追踪代理的渠道改为实际 Sub2API 基址。关闭指向旧检测服务的提示词审计，保留原生关键词预拦截。只在确认直连可用后，在私有配置设置 `direct_channels_ready: true`。迁移期间先关闭自动处罚，旧网关直连期间可能没有计次。
3. 已有只读角色的环境用数据库所有者执行新版 [events.sql](../events.sql) 更新视图。视图只纳入 pre_block 的关键词、内容拦截和哈希拦截。不要重复创建角色。
4. 用同版本的工具联合更新。新镜像必须声明 io.speedfaster.native-trace=1。健康检查后只移除本项目废弃的代理。首次直连版本建立新基线，不提供到旧代理的版本回滚。工具不会修改业务渠道或 Sub2API 审计配置。
5. 在渠道额外设置开启 Sub2API 请求追踪并验证后再启用计次。后续版本可以在直连版本之间联合回滚或单独回滚风控。切换前确认上游审计模式与目标版本一致。

## 首次业务接线

- 在 Sub2API 管理原生风控。启用 pre_block 和目标分组，按需配置原生词表，关闭共享账号自动封禁。New API 只显示归属与处罚，不管理词表。
- 用测试渠道直连 Sub2API，打开 Sub2API 请求追踪。保持 ERROR_LOG_ENABLED=true。仅共用 HTTP 转发路径支持此功能，WebSocket 和独立任务传输不承诺覆盖。
- 在本地隔离环境先验证正常与拦截请求、Request ID 和用户的唯一关联。线上切换前另行安排受控验证。初始化默认不自动封禁；Sub2API 原生策略仍可拦截请求。已有持久化策略优先于启动默认值。未配置 targets 时不处罚账号。
- 工具不直接修改生产渠道、审计开关、用户或订阅数据，也不自动重置数据库内容。上述接线与专用身份需单独确认。

## 日常操作

### 升级到原生审计版本

清单格式仍为 schema 2，组件契约为 API v2、状态 1、工具 3。旧工具拒绝新候选。先暂停自动更新并备份当前工具、配置、策略卷和数据库。原来曾启用外部检测的实例，请用旧工具先停用该服务及其上游接线，完成直连迁移。预检会检查当前 Compose 项目正在运行的服务，发现遗留的外部检测容器时会在切换前中止，不自动删除容器。清除旧配置中的上游管理凭据及废弃开关。新工具只向 Worker 传递内部服务密钥、只读数据库密码和 New API 操作员密码。

使用该候选的工具包，核对 deploy.sh 指向的工具目录。已有 risk_reader 时在 Sub2API 数据库执行一次新版 [events.sql](../events.sql) 更新只读视图，不再执行 init-db。旧视图过渡期间 Worker 也只读原生来源。由旧版直连组合升级时首次必须联合 update。新装仍用 install。升级后核对镜像与服务，再恢复自动更新。首次回退应联合回滚到已安装的旧版直连组合。不能跨契约单独替换 Worker。

在原应用目录执行，update 自动按镜像 ID 对比，组合不变时跳过。若手动改变网络、凭据或宿主机 Compose 配置，需要单独规划配置重载。镜像增量更新不会自动处理此类变更。

```bash
./deploy.sh                # 按配置的渠道选择版本，仅切换变化的服务
./deploy.sh update risk    # 只切换 Worker，要求候选与运行中的应用完全匹配
./deploy.sh rollback risk  # 用本机上一次已部署风控镜像，保留当前应用
./deploy.sh deploy "$SHA"  # 可选，SHA 为已发布的完整 40 位提交号
./deploy.sh status         # 服务、旧记录、联合版本和健康状态
./deploy.sh backup         # MySQL 与风控状态
./deploy.sh healthcheck    # 单独检查
./deploy.sh rollback       # 恢复前一组直连镜像及其组件配置
```

- `update risk` 可加完整发布提交号，正式渠道仅作核对。若清单要求更换应用、运行镜像与本地状态不符或契约不匹配，操作拒绝执行。没有旧风控基线时也不能单独回滚。
- 单独回滚使用本机上一组风控镜像 ID 与现有应用重组，核验同一来源分支和兼容声明。中间只升级过应用也保留风控历史。重组会在本机记录两端提交和摘要以及回滚来源，status 以实际部署的组件为准。该操作既不创建远程候选也不更改渠道。下次普通更新仍会跟随目标渠道。若需要维持回滚结果，暂停自动跟随。
- 风控切换前快照策略和 SQLite，不触发 MySQL 备份或重启主应用。短暂切换期间审计可能受影响。健康检查失败时只恢复本次涉及的容器。中断时 pending.json 保留原始范围，执行 `./deploy.sh rollback` 恢复未完成的操作。禁止同时运行多个 worker。
- 现有 `restore <文件>` 仍仅恢复 MySQL，先备份当前数据库。该命令会写库。启用联合版本后仅接受完整提交号，不能指定 latest 或短标签。正式渠道指定 SHA 只核对已晋级版本，不能跳过审批。开发和预发布可按 SHA 选择测试版本。历史 GHCR 部署仅在未进入联合管理时使用。不要用单独的 docker compose up 绕过版本覆盖文件。
- 默认不会上传备份。可在独立私有备份仓库、确认允许对外发送的前提下显式启用 SF_BACKUP_GIT=1，范围仅限 MySQL 的 sql.gz。数据库和风控备份各保留最近 14 份。不得把备份、密码、实际 settings.json 或 SQLite 数据放进源码 Git。
- 版本覆盖文件在配置目录下 deployments/<版本>/overlay.json，实际密钥在运行时解析。风控卷 sfpolicy 和 sfstate 保留现有规则、计次和到期时间。更新和回滚不会删除这些卷。备份目录 deployments/backups 存放在线 SQLite 快照及策略 JSON。恢复风控快照前需停掉 worker、核实账号处置与持久化状态一致，避免重放旧事件。镜像回滚不回滚部署工具、MySQL、应用迁移、Sub2API 配置或封禁记录。
- 健康检查失败自动尝试恢复上一版。若中断后存在 pending.json，先检查现场，再执行 rollback。回滚到首次安装前必须先恢复原渠道及原审计配置，避免请求继续指向停止的代理。自动恢复失败时保留现场并人工复核。切换可能短暂中断流量，不承诺无中断发布。不要清理仍在使用的回滚镜像。

## 本地验证

在仓库根目录运行 `python3 -B deploy/sf-risk/ops/test_deploy.py` 和 `python3 -B scripts/test_ghcr.py` 做离线检查。风控单元测试在 `services/sf-risk` 下执行 `node --test`，或运行临时容器并为 /tmp 提供可写 tmpfs。正式运行的 worker 根文件系统为只读。

历史 v2 演练使用回环 Registry、独立 Compose 项目、合成版本、真实 MySQL 和 PostgreSQL 及模拟上游。验证了首次升级、仅风控切换、仅应用切换、重复更新、错配拒绝、离线风控回滚、应用升级后的风控回滚和故障注入后的自动恢复。临时仓库演练使用模拟审批记录，验证晋级前后索引摘要不变。
