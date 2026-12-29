# sf-idlab 动态路由联调

仅用于独立的本机实验。使用真实 New API、Sub2API 0.2.30、PostgreSQL 15、Redis 7、Node 24 Worker 和合成账号。模型服务由本地 mock 代替。后台仅绑定 `127.0.0.1:13001` 和 `127.0.0.1:18080`，不发布数据库或 Worker 端口。所有业务容器只接入内部网络，单独的 TCP 入口只连接两个固定的 HTTP 服务。

## 启动及复测

在业务仓库根目录准备已构建的 `web/dist`、Go、Bun、Python 3、Docker Compose 和与 Docker 主机架构匹配的 Linux 可执行文件。Node 取自官方发行包，Sub2API 取自 Wei-Shaw/sub2api 的 v0.2.30 发布包。先对照发行方校验和验证两份下载。脚本在用户目录的私有路径复制二进制、安装依赖、生成随机凭据并启动固定项目 `sf-idlab`，已有同名实例或数据卷会拒绝覆盖。

```sh
python3 -B services/sf-risk/lab/create.py "$LINUX_NODE" "$LINUX_SUB2API"
# 进入上一步输出的本机实验目录
python3 -B verify.py
python3 -B verify.py --outage
python3 -B verify.py --enforcement
docker compose ps
```

登录 New API 使用 `labadmin`，密码字段为 `ADMIN2`。Sub2API 使用 `lab@example.invalid`，密码字段为 `ADMIN`。凭据保存在实验目录私有的 `.env`，勿将其放进仓库。重新打开同一实验目录的服务可执行 `docker compose start`，结束时用 `docker compose stop` 保留数据卷。

验证脚本检查项目、受限网络、合成账号、模拟模型服务、初始渠道和 Key。仅在初始实验数据上运行。脚本会临时修改实验库中的渠道、Key 和能力表，检查报告后恢复基线，保留生成的测试事件。`--outage` 单独模拟查询权限中断，恢复后验证下一次拦截。请勿在已自行修改的实验数据、共享实例或生产上运行。

### 自动封禁复测

本机不配置目标名单，默认范围为全部普通用户，只有合成账号 alpha 属于普通用户。自动开关关闭。通过 [风控中心](http://127.0.0.1:13001/risk-center) 可以查看或编辑策略。复测前关闭自动封禁并确认无未解除的处置。

`--enforcement` 使用与部署版本相同的 Worker 和风控中心接口。临时挂载独立策略与 SQLite，验证免封期间仅复核、移出免封后首次警告、第二次封禁 60 秒、重启后唯一、到期解封、第三次永久封禁、关闭策略、二次验证手动解封和 SSE 恢复。完整绑定时普通健康检查和发布校验均应通过。重启前后的策略与状态摘要须一致。旧的 `--temporary` 选项只走到自动解封。脚本结束时恢复原卷，核验账号、原策略与复核事件。仅限固定的本地合成环境。

频繁重复启动实验可能触发网关登录限流。遇到 HTTP 429 时等窗口结束再复测。跨发布比较的绑定标识在凭据与归属未变化时保持稳定。网关重启会更换请求证明使用的槽位代次，重启前未核实的事件可能标为 `mismatch`，不会跨代计次。可用 `docker compose exec -T risk /node ops/routing.mjs` 检查观察进程与独立读取是否一致。

## 工作方式与限制

- 单个受管 OpenAI 兼容实例。网关按 `SF_ROUTE_ORIGIN` 精确识别目标，在渠道管理写入后合并刷新，每 15 秒读取一次完整快照兜底。只读共享目录中保存临时 HMAC 匹配值和槽位代次，只有网关可写。对实际 Bearer 凭据和目标都能确认的 403 响应，保存最长约十分钟的 Trace 证明。没有可验证的槽位时，事件不会被猜测归属。
- [routes.sql](routes.sql) 仅用于全新实验库。数据库匹配函数只读，限定一个获准的上游用户。使用独立角色、配置表和 pgcrypto，无业务表触发器或生命周期序号表。Worker 的 `risk_reader` 只能调用匹配函数和读取既有拦截视图，不能直接读取 Key 表、匹配密钥或原始审核表。网关与数据库使用独立于管理令牌的匹配密钥，不向 Worker 分发。
- Worker 约每 5 秒核验一次绑定，处理命中前再次复查。通过既有管理员报告的 `routing` 查看覆盖状态、最近同步时间、匹配数和未覆盖渠道。合法空集为 `idle`，部分未匹配为 `partial`，来源异常或网关快照超过 60 秒为 `unavailable`。不再支持静态映射。
- Worker 在进程内区分已观察到的撤销与恢复。两次查询之间短暂失效后恢复的 Key 可能无法识别。首次同步前、网关重启换代、超过回查窗口或无法证明实际凭据时，可能缺失复核记录。当前不保证补录。新 Key 须先在渠道配置，Worker 不接管凭据分发。
- 单 Worker 运行，观察期间命中进入 `review`。生产数据库迁移、N100 实机验收和跨版本回滚仍待验证。不可直接安装到生产。参考 OWASP Authentication、Session Management、REST Security 和 Secrets Management Cheat Sheets 的最小权限、凭据隔离和日志保护要求。本机内部网络使用 HTTP，不适合跨主机传输。

## 单独复测 SQLite 回退

在有旧版 Git 对象的业务仓库根目录用 Node 24 执行 `node services/sf-risk/lab/check-store.mjs`。脚本仅创建临时 SQLite，依次用旧版、新版、旧版、新版打开，检查事件、绑定、封禁、游标和完整性。此次精确兼容放行只覆盖已核对的两份 store.mjs 文件。此项不计入 N100 验收。
