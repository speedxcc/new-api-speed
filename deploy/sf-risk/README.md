# Sub2API 审计与 New API 用户处置服务

本机实验用。基线为 merge-upstream-quota 的 e8609c0。网关版本为 New API v1.0.0-rc.23-speed.1 与 Sub2API 0.2.30。服务独立部署，不需要修改网关表结构或认证流程。

## 组件

- guard.mjs 实现内网 OpenAI 兼容的文本检查接口。Sub2API 提示词审计连接 http://guard:8090，模型名 local-policy。规则对中英文做 NFKC、大小写及不可见字符归一化，检查直接要求解除安全限制或提取隐藏指令的内容，排除部分否定句和技术讨论。输出 QwenGuard 兼容格式。没有使用大模型，不会将输入写到本服务的日志里。
- events.sql 在本地 Sub2API PostgreSQL 定义只读视图。先准备没有任何继承权限的登录角色 risk_reader。仅处理命中并拦截的 keyword_block 与 critical/Block，限制共享用户和 Key 编号。视图不包含请求原文。Sub2API 本身的审计数据按其配置保存，测试请使用合成内容。
- worker.mjs 以该视图为输入，每 1.5 秒轮询，回看 180 秒应对延迟提交。启动时从当前时刻开始，重启从本地 SQLite 游标恢复。必须单实例运行并持久化 /state。窗口外不计数。查不到 New API 日志时退避重试，9 次仍不匹配则标记 unresolved。
- gateway.mjs 访问容器网络内固定的 http://newapi:3000。用独立的本地普通管理员 riskoperator 登录，在 enable / disable 前使用 /api/verify 取得绑定目标用户和操作的一次性证明，再调用 /api/user/manage，操作后查询状态。禁止给本组件真实生产管理员凭据。
- store.mjs 对关联 ID 和前台请求 ID 分别去重。只有单条 New API type=5 日志、渠道、时间差（90 秒内）、令牌、模型、用户角色和白名单一致时才计数。非目标用户只进入 review。403 本身不作为命中依据。单次事件异常、重复、身份不一致均不执行封禁。
- 自动处置只作用于 New API 普通用户。保持 Sub2API 的共享账户自动封禁关闭。手动解除只允许本服务确认封禁的账户，之后归档旧记录并清空当前周期。操作中断或结果不明确时保留 holds 等待核实，不重放可能已成功的封禁或解封。不要与其他处置进程并发操作同一个账号。

## 测试与运行

Node 24，使用 node:sqlite。测试可直接使用 `node --test policy.test.mjs`。在本目录构建 `docker build -t sf-risk:dev .`。同一镜像分别执行 `node guard.mjs` 和 `node worker.mjs`。容器与数据库都在内网，不发布这两个服务的端口。

| 环境变量 | 说明 |
|---|---|
| READER_PW、OPERATOR_PW | 本地 PG 只读账号和 New API 管理员密码，禁止入库 |
| SHARED_KEY_ID、SHARED_USER_ID | Sub2API 指定共享凭据编号和用户编号 |
| CHANNELS | New API 允许的内部渠道编号，以逗号分隔 |
| TARGETS | 仅允许测试账号，格式为 数字ID:用户名，多组用逗号分隔。默认空 |
| AUTO_DISABLE | 仅值为 true 时启用计数处置，默认观察模式。观察期记录不会计入新处置 |
| THRESHOLD、WINDOW_HOURS | 默认 3 次及 24 小时，最小 2 次，最长 168 小时 |

Nginx 内部代理使用下列关键指令。禁止把前端用户自带的 ID 当作可信 ID。New API 必须开启 ERROR_LOG_ENABLED。两端应用时钟应对齐。

```nginx
proxy_set_header X-Request-ID $request_id;
proxy_set_header X-Oneapi-Request-Id "";
proxy_set_header X-Client-Request-ID "";
proxy_hide_header X-Oneapi-Request-Id;
add_header X-Oneapi-Request-Id $request_id always;
proxy_intercept_errors off;
proxy_next_upstream off;
```

运行容器中使用 `node worker.mjs report` 查看最近 100 条事件、40 条处置、当前计数、心跳和待核实状态。使用 `dismiss <trace>` 撤销未处置的误报，`ban <trace>` 人工处置白名单中仍在窗口内的有效 strike，`release <uid>` 手动解除已确认的本服务封禁。均作为 worker.mjs 的参数。这些命令供本地 Docker 操作员使用。页面管理通过下文的 New API 鉴权接口进行，内部服务不向宿主机开放管理端口。

## 限制

规则只检查收到的文本。技术讨论可能误报，隐晦意图可能漏报。不能由此判定客户端逆向、协议来源或全部限制规避行为。不得将实验阈值直接用于生产。未覆盖 WebSocket、多副本、长时间故障和生产吞吐量。实际部署前需独立评估日志保留、专用身份的权限、传输加密、人工申诉、精确率和回滚方案。

## New API 风控中心（本机）

从 New API 的管理员菜单打开「风控中心」（/risk-center）。需要超级管理员浏览器会话，拒绝普通账号、普通管理员及 PAT。登录身份与二次验证复用 New API，手动封禁和解封需要绑定目标 ID 及具体操作的一次性证明。页面每 15 秒更新一次。管理员通过 /api/risk-center 调用固定的内部服务地址，禁止透传浏览器凭据和自动跟随重定向。SF_RISK_SECRET 应由本地安全随机生成至少 32 字符，只提供给 newapi 和 risk，不传给 guard 或浏览器。

- 风险事件按时间倒序展示最近 500 条，支持按前台请求号、审计 ID、用户 ID、令牌编号和模型过滤。只显示事件元数据。上方 24 小时统计独立于计次时长，撤销不会抹去原始拦截事实。
- 检测规则包含四个中英文规则组与自定义短语。任何归一化短语命中优先拦截。草稿试跑在服务内部执行，不调用模型，不产生风控事件。这里仅配置本机 Guard，Sub2API 关键词独立生效。
- 在封禁策略中配置自动开关、窗口 1–168 小时、阈值 2–100 次和 TARGETS 范围内的账号。关闭自动封禁不影响请求拦截。窗口内仍有效的计次会参与更新后的判定，可能立即触发封禁。解封需要手动操作。共享上游自动封禁保持关闭。
- Guard 检测规则和封禁策略共同保存。Sub2API 关键词使用独立保存按钮。修改先在服务端校验，经版本检查后原子替换 /policy/settings.json。策略卷仅 risk 可写，guard 以只读方式加载。已保存值优先于初始环境默认值。不要在有策略时直接删除 TARGETS 中的账号，先在页面取消选中。策略历史保留 30 次字段摘要，处置记录列出最近 100 次。
- 不要公开 8090/8091，也不要把测试栈直接搬到生产。业务进程为单实例；没有做分布式写锁。管理接口、界面和服务需要一起部署到本机。
- 检查指令包括 node --test（本目录），bun run test src/features/risk-center、bun check -b（web），以及根目录 Dockerfile 构建。身份验证设计参考 [OWASP Authentication](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html)、[Session Management](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)、[CSRF Prevention](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html)。本地验证已覆盖角色拒绝、管理操作授权、证明重用拒绝、版本冲突和配置持久化，不代表完成安全认证。

## Sub2API 原生关键词

超级管理员进入「风控中心 → Sub2API 关键词」。页面在打开时读取当前列表，停留期间每 30 秒同步。每行一条，最多 10000 条，每条最多 200 个 Unicode 码点，去首尾空格、忽略空行、拒绝大小写重复。内嵌换行等无法安全往返的旧词表须先在原后台处理。清空须确认。启用范围、审核模式和模型过滤沿用原生设置，前置拦截和关键词模式须已启用。共享账号自动封禁开启时页面只读。

New API 的 GET / PUT /api/risk-center/keywords 复用超级管理员会话校验。PUT 要求 JSON 和自定义请求头。risk 在隔离网内登录本机 sub2api:8080，读取 /api/v1/admin/risk-control/config 与 status，写入只提交 blocked_keywords，保存后回读核对。检测到版本变化时放弃修改，保留页面草稿。原生接口缺少原子条件写入，避免两个后台同时提交。写入结果不明时先重新读取，不自动重试。最近 30 条操作显示操作人、时间、条数变化和结果，不在操作记录保存词表。

本机 risk 容器通过 SF_LAB_SUB_PASSWORD 使用合成管理员密码，登录地址与测试账号固定，访问令牌仅在进程内缓存，禁止跟随重定向。密码、令牌、审核服务凭据不返回给浏览器。原生管理员权限较广，实验网络使用 HTTP，仅用于本地内网。生产使用前需解决最小权限、凭据托管与传输加密。node --test 覆盖词表边界、并发与写入结果不明确等场景。
