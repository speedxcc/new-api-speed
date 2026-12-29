# Sub2API 审计与 New API 用户处置服务

单机联合更新工具、原脚本接入和部署限制见 [部署说明](ops/README.md)。[动态路由实验](../../services/sf-risk/lab/README.md)使用本机 New API 和 Sub2API 0.2.30。服务独立部署，不需要修改网关表结构或认证流程。

## 组件

- 网关对受管地址自动启用 Sub2API 请求追踪。直连上游时每次 HTTP 尝试使用独立 ID，前台 Request ID 保持不变。
- events.sql 在本地 Sub2API PostgreSQL 定义只读视图。先准备没有任何继承权限的登录角色 risk_reader。仅处理预拦截的 keyword_block、block、hash_block，限制共享用户和 Key 编号。视图不包含请求原文。Sub2API 本身的审计数据按其配置保存，测试请使用合成内容。
- worker.mjs 以该视图为输入，每 1.5 秒轮询，回看 180 秒应对延迟提交。启动时从当前时刻开始，重启从本地 SQLite 游标恢复。必须单实例运行并持久化 /state。窗口外不计数。查不到 New API 日志时退避重试，9 次仍不匹配则标记 unresolved。
- gateway.mjs 访问容器网络内固定的 http://newapi:3000。用独立的本地普通管理员 riskoperator 登录，在 enable / disable 前使用 /api/verify 取得绑定目标用户和操作的一次性证明，再调用 /api/user/manage，操作后查询状态。使用专用账号。Worker 在内存中复用并轮换同一登录会话，正常停止和部署检查结束时注销。强制杀进程或网关离线仍可能留下会话，遇到登录冲突先检查专用账号的活跃会话，勿放宽全站限制。
- store.mjs 对关联 ID 和前台请求 ID 分别去重。只有单条 New API type=5 日志、渠道、时间差（90 秒内）、令牌、模型、账号身份和处罚范围都符合要求时才计数。免封或范围外用户只进入 review。403 本身不作为命中依据。单次事件异常、重复、身份不一致均不执行封禁。
- 自动处置只作用于 New API 普通用户。保持 Sub2API 的共享账户自动封禁关闭。手动解除只允许本服务确认封禁的账户，之后归档旧记录并清空当前周期。操作中断或结果不明确时保留 holds 等待核实，不重放可能已成功的封禁或解封。不要与其他处置进程并发操作同一个账号。

## 测试与运行

Node 24，使用 node:sqlite。测试可直接使用 `node --test policy.test.mjs`。在仓库的 `services/sf-risk` 目录构建 `docker build -t sf-risk:dev .`。启动 `node worker.mjs`。容器与数据库都在内网，不发布这两个服务的端口。

| 环境变量 | 说明 |
|---|---|
| READER_PW、OPERATOR_PW | 本地 PG 只读账号和 New API 管理员密码，禁止入库 |
| SF_ROUTE_DIR | 网关写入、Worker 只读的专用挂载目录。静态映射参数已移除 |
| SF_ROUTE_KEY、SF_ROUTE_ORIGIN | 仅在网关配置。匹配密钥和受管地址需与受限数据库函数一致 |
| TARGETS | 旧版定向策略的可选账号，格式为 数字ID:用户名，多组用逗号分隔。全体模式无需填写 |
| AUTO_DISABLE | 仅在首次创建策略时决定初始状态，默认观察。已保存策略优先。观察期记录不会计入新处置 |
| THRESHOLD、WINDOW_HOURS | 默认 3 次及 24 小时，最小 2 次，最长 168 小时 |

### 直连与追踪

将渠道的 Base URL 设为实际 Sub2API 地址，例如 `http://sub2api:8080`。精确匹配受管地址后自动开启追踪。启用 `ERROR_LOG_ENABLED`，两端时钟保持同步。在通用 HTTP 转发路径（含 SSE）中，New API 会覆盖客户端的关联头，为每次上游尝试生成独立的 32 位十六进制请求号。它作为 `X-Request-ID` 发给 Sub2API，并存入 New API 日志的 `upstream_request_id`。前台 Request ID 仍然用于查询原始请求和重试去重。

验证时，用合成关键词触发一次预拦截，按 Sub2API 的 `content_moderation_logs.request_id` 反查 New API 的 `upstream_request_id`。成功请求的 `usage_logs.request_id` 可能使用独立的客户端编号，不能用来替代审计号。Worker 部署检查只访问 New API 的 `/api/status` 和 Sub2API 的 `/health` 检查连通性，不产生模型调用，仍需单独验证渠道开关和匹配结果。

运行容器中使用 `node worker.mjs report` 查看最近 100 条事件、40 条处置、当前计数、心跳和待核实状态。使用 `dismiss <trace>` 撤销未处置的误报，`ban <trace>` 人工处置策略范围内仍在窗口内的有效 strike，`release <uid>` 手动解除已确认的本服务封禁。均作为 worker.mjs 的参数。这些命令供本地 Docker 操作员使用。页面管理通过下文的 New API 鉴权接口进行，内部服务不向宿主机开放管理端口。

## 限制

检测范围取决于 Sub2API 的原生策略。技术讨论可能误报，隐晦意图可能漏报。不能由此判定客户端逆向、协议来源或全部限制规避行为。不得将实验阈值直接用于生产。未覆盖 WebSocket、多副本、长时间故障和生产吞吐量。实际部署前需独立评估日志保留、专用身份的权限、传输加密、人工申诉、精确率和回滚方案。

## New API 风控中心（本机）

从 New API 的管理员菜单打开「风控中心」（/risk-center）。需要超级管理员浏览器会话，拒绝普通账号、普通管理员及 PAT。登录身份与二次验证复用 New API，手动封禁和解封需要绑定目标 ID 及具体操作的一次性证明。页面每 15 秒更新一次。管理员通过 /api/risk-center 调用固定的内部服务地址，禁止透传浏览器凭据和自动跟随重定向。SF_RISK_SECRET 应由本地安全随机生成至少 32 字符，只提供给 newapi 和 risk，不传给浏览器。

- 风险事件按时间倒序展示最近 500 条，支持按前台请求号、审计 ID、用户 ID、令牌编号和模型过滤。只显示事件元数据。上方 24 小时统计独立于计次时长，撤销不会抹去原始拦截事实。
- 在封禁策略中配置自动开关、窗口 1–168 小时、阈值 2–100 次和免封用户 ID。新策略默认适用于全部普通用户，包含新注册用户。管理员、超级管理员及免封名单内账号不受新处罚。名单上限 500 个不同的正整数 ID。保存后生效。加入免封名单不会自动解除现有封禁，移出后不追罚豁免期事件。关闭自动封禁不影响请求拦截。窗口内仍有效的计次会参与更新后的判定，可能立即触发封禁。永久封禁须手动解除，临时封禁由 worker 到期解除。共享上游自动封禁保持关闭。
- New API 只保存封禁策略。修改先在服务端校验，经版本检查后原子替换 /policy/settings.json。策略卷仅 risk 可写。已保存值优先于初始环境默认值。旧策略存在已选账号时保留定向范围。切换至全体时无需修改服务器配置。维护旧定向名单前先核对策略、身份和待解封账号。策略历史保留 30 次字段摘要，处置记录列出最近 100 次。
- 不要公开 8091，也不要把测试栈直接搬到生产。业务进程为单实例；没有做分布式写锁。管理接口、界面和服务需要一起部署到本机。
- 检查指令包括 node --test（本目录），bun run test src/features/risk-center、bun check -b（web），以及根目录 Dockerfile 构建。身份验证设计参考 [OWASP Authentication](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html)、[Session Management](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)、[CSRF Prevention](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html)。本地验证已覆盖角色拒绝、管理操作授权、证明重用拒绝、版本冲突和配置持久化，不代表完成安全认证。

## 原生审计与权限

只在 Sub2API 后台维护词表、审核范围和拦截模式。Worker 用 risk_reader 查询 sf_block_events 视图，只接受原生 pre_block 下 keyword_block、block 和 hash_block，排除自动封禁事件。仅记录的审计不计次。新版本不登录上游后台、不接收请求正文，旧版规则试跑与词表管理接口均撤销。健康检查使用不带凭据的上游 /health。现有策略卷与历史记录保留，旧检测来源不能再用于新的违规计次或按事件处罚。

权限回归参照 [OWASP ASVS 5.0.0](https://owasp.org/www-project-application-security-verification-standard/) V8.3.1 与 [Authorization Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html)。New API 路由和 Worker 服务端均移除旧接口，保留角色、服务身份、单次处置证明校验。本机验证包括旧接口不可访问、越权拒绝、证明重放拒绝及停机补记。riskoperator 仍具有普通管理员权限，本次没有缩小该角色权限。

## 封禁管理

超级管理员从侧栏进入 `/suspensions`，可以搜索已核实的账号、查看请求号和来源、期限及操作记录。新封禁要求账号仍在策略范围内，并通过 ID、用户名、普通角色及状态核验。手动封禁需要窗口内有效事件或非空原因，手动封禁和解封均复用针对该账号和动作的二次验证。手动处置的说明会存入本地审计记录，请勿输入密钥或用户请求原文。

- 分级默认关闭，保留旧策略。开启自动封禁和分级处罚后，首次有效计次显示站内警告，默认第 2 次临时封禁 1440 分钟，第 3 次永久封禁。临时阈值至少为 2 且低于永久阈值。永久阈值至多 100，时长 1–525600 分钟，统计窗口 1–168 小时。窗口内一批并发请求达到多档时按最高档处置。
- 普通用户登录网页后，前台通过 `/api/user/risk-warning` 获取当前会话的布尔提示，每 30 秒刷新。接口不接收目标用户参数。未接入邮件、外部消息或 API 客户端推送。命中请求仍由原网关拦截。
- 封禁时间从确认账号停用算起。已生效的期限保存在 riskstate 的 SQLite 中，修改策略不追溯改动已有期限。worker 每轮在拉取事件前检查到期项，重启后继续。暂停自动封禁不影响到期解除。永久封禁及旧版记录无截止时间。服务离线时需等待恢复，操作结果不明时只进入复核，禁止与外部账号处置并发操作。
- 由分级策略触发的临时封禁到期，原计次额外保留一个封禁时设定的统计窗口，仅新命中可触发升级。手动解封及手动临时封禁到期均重置计次。被封禁期间账号不会新增有效计次。用户恢复后旧事件归档，操作历史保留。
- 测试指令见前文。enforcement.test.mjs 使用可控时间覆盖重启、过期、复核和身份变化。实验目录的 `verify.py --enforcement` 仅对 sf-idlab 合成账号执行真实 1 分钟计时、重启、永久封禁及管理员解封。
