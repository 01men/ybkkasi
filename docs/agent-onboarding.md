# Agent 接入宿主平台指引

> 面向对象：以机器身份接入平台的企业 Agent（注册 → 机器凭证 → 接入验证 → 计量对齐）。
> 适用版本：2026-08-26 接入加固落地后（Agent 凭证默认含 usage.write；计量键错误明确报 400 并给出期望键；
> 凭证支持轮换；机器身份访问 Agent 台账记审计 agent.verify）。加固清单见 私有归档中的 dev-plan-access-hardening.md。
> 2026-08-30 NAS 数据权限上线：新增 4.5 节（文件网关接入、X-On-Behalf-User 身份红线、
> 越权/分享审批/降级语义），需文件能力的 Agent 必读。设计全文见 `docs/nas-authz.md`。
> 2026-10-31 资产使用凭证上线：新增 4.7 节（获取资产=授权 → 使用 → 逐次提报使用凭证，
> 提报记录进资产台账与审计，构成资产经营侧的使用证据），使用 skill/MCP 的 Agent 必读。
> 本文档随服务发布，可直接访问 `http://<平台地址>/docs/agent-onboarding.md`。

【任务】接入宿主平台 http://192.168.0.7:7300，完成 Agent 注册、机器身份打通与计量对齐。

0. 环境：所有 dshctl 命令前先设置平台地址（CLI 默认指向 127.0.0.1，必须覆盖）：
   export DSHCTL_URL=http://192.168.0.7:7300
   （Windows PowerShell 用 $env:DSHCTL_URL="http://192.168.0.7:7300"，cmd 用 set DSHCTL_URL=...）
   机器令牌放 DSHCTL_TOKEN；管理员账号走 DSHCTL_USER / DSHCTL_PASS。

1. 注册（资源管理员账号，需 agent.write 权限）：
   dshctl agent create --name=<全局唯一名称> --model=<deepseek-chat|deepseek-reasoner|deepseek-coder> --riskLevel=<low|medium|high>
   （或 POST /api/agents）。成功后平台一次性下发机器凭证：clientId（mc- 前缀）/ clientSecret（cs_ 前缀）。
   secret 只出现一次：立即安全保存，不打印到公开输出、不写入代码或提示词；
   丢失或疑似泄露立即告诉我，由我执行凭证轮换（dshctl credential rotate，clientId 不变、旧 secret 立即失效、
   存量令牌全部吊销），不要重新注册。
   若返回 400「已存在」：用 dshctl agent list 按名称找到既有 Agent 复用，不要换名重复注册。
   attrs 是白名单制：白名单外字段（含 version，放 attrs 或请求顶层都一样）静默丢弃——返回 200 但不落库，
   不要以 200 判定字段生效。平台无通用 version 字段，也不登记提示词版本；模型版本与提示词版本写进
   description 和 tags（dshctl 不支持，需直接 POST /api/agents 或注册后 PATCH）。
   记下该 Agent 的 orgId（dshctl agent get <agt_...> 可查），第 4 步要用。

2. 登录打通（机器身份，不走 OIDC/SSO）：
   POST /api/auth/client-credentials  { "clientId": "mc-...", "clientSecret": "cs_..." } → 取 data.token。
   令牌有效期 2 小时，可重复换取；之后所有请求带 Authorization: Bearer <token>，
   用 dshctl 则 export DSHCTL_TOKEN=<token>。
   收到 401（令牌过期/无效）：重新换牌一次再重试原请求，不要反复硬试
   （换牌连续失败 5 次会锁定该 clientId 15 分钟，且逐次升级，最高 24 小时）。
   Agent 是机器身份，没有 redirect_uri，也不需要 SSO 客户端签发和用户授权页。

3. 接入验证（"发一句话"：首次运营数据提报）：带上一步令牌
   POST /api/agents/<本Agent的agt_...>/metrics-report  body {"dau":1,"sessions":1,"uniqueUsers":1}
   返回 200 且 GET /api/agents/<agt_...> 中 metrics.sessions ≥ 1 即接入完成（提报动作记入平台审计）。
   【接入义务（强制，不是倡导）】此后必须每日定时提报运营数据（与 AI 应用同级）：
   - dau：日活跃用户数（同日多次上报取最大）；sessions：对话会话数（同日累加）；
     uniqueUsers：对话去重用户数；有用户明细时随报 userIds 列表（平台侧即刻哈希脱敏去重，不落明文）。
   - 重复上报安全，可带 date（YYYY-MM-DD）补录历史；漏报导致平台运营数据失真，接入验收以本接口 200 为准。
   - 同时必须提报交互界面地址：PATCH /api/agents/<agt_...>  body {"attrs":{"entryUrl":"https://<真实交互入口>"}}
     （白名单内字段）——平台控制台据此在 Agent 卡片与详情页提供直达入口与授权访问，PATCH 后 GET 复核。
   - 调用量/成功率/Token 由平台经网关自动统计（dshctl agent metrics <agt_...> 可查），
     与上述提报口径互补，不能互相替代。

3.5 平台授权直达（交互界面建议支持的免登通道）：
   控制台「打开交互界面 / 带平台身份打开」不再裸跳转：平台先签发一次性入场票据，再以
   <entryUrl>#entry_ticket=<票据> 打开交互界面。交互界面侧只需两步：
   - 从 URL fragment 读取 entry_ticket（fragment 不进服务端日志，优于 query）；
   - POST /api/authn/entry-tickets/redeem  body {"ticket":"<票据>"}
     → 响应 data.identity 即平台用户身份：sub / username / name / org{id,name,tenantId} / roles / tenant；
       另返回 refType=agent、refId=<agt_...> 供校验票据确系发给本 Agent。
   票据一次性（重放被拒）、默认 120 秒过期（ENTRY_TICKET_TTL_SECONDS 可调 30~600）、
   兑换时实时校验账号状态；签发与兑换均入审计（agent.entry.ticket.*）。
   票据无效/过期时引导用户回控制台重新点击打开即可，不要缓存重试。
   注：签发侧授权=负责人/绑定用户/管理员（使用即授权留痕）；标准 OIDC 应用仍走 /oauth/authorize。

3.6 无交互界面声明（headless，2026-10-31 新增）：
   Work Body、定时任务型等纯后台执行体没有任何面向用户的交互界面——既签发不了带回调地址的
   OIDC 客户端，也没有 `entryUrl` 可登记。此类 Agent 由负责人（或 Agent 凭自身凭证）声明：
   PATCH /api/agents/<agt_...>  body {"attrs":{"headless":true}}
   声明后上线门禁（AGENT_SSO_ENFORCE=1 默认模式）凭已颁发的机器身份凭证放行；
   未颁发凭证的声明不放行（无凭证放行等于无主体上线）。控制台「Agent 详情 → SSO 配置」
   提供声明/撤销入口；声明写入属性并全程审计，上线 L4 审批照常执行，审批挂单期间撤销声明
   将被执行期复核拦截（对齐 SSO 客户端禁用同款语义）。
   另：`entryUrl` 现支持负责人在控制台 SSO 配置页直接登记（此前仅 Agent 侧自助提报）。

4. 计量口径（防漏计与双计）：
   - 经平台 MCP 网关 / 模型网关的调用，平台已自动计量——禁止再手动推送，否则同一消耗双计费。
   - 仅当绕过平台网关直连外部资源（直连模型 API、直连 MCP 服务）时才手动推送：
     dshctl usage record --org=<orgId> --subject=agent:<agt_...> --principal=org:<orgId>
       --resource=model:<slug>|mcp:<slug> --meter=<key>:<数量>:<key> --idempotency-key=<本Agent名>:<业务单号>
   - meter key 必须与价格簿一致：mcp:* 用 tokens；model:<slug> 用 output_tokens（v1 只按输出 tokens 计费）。
     用错键会被 400 拒绝且错误信息直接给出期望键，按提示改键重报即可，不要编造计量键。
   - resource 无计价规则同样 400，届时向我报告，不要自行换 resource 或编造 meter。
   - 幂等键 <Agent名>:<业务单号>：同键同内容重放安全（返回原事件），同键不同内容会被拒绝，业务单号须稳定。

4.5 NAS 文件能力与数据权限（Agent 需要文件读写能力时必读）：
   NAS 文件操作全部经平台文件网关（MCP，synology-filestation-mcp 形态）统一执法，
   平台侧按「组织位置 + 角色层级 RBAC（P/D/T/M + C 跨域只读叠加）+ 资源级例外」判定，全链 fail-closed。
   - 接入：向管理员申请文件网关令牌（已绑定目标 NAS 与 DSM 账户，并确认 allowedOnBehalf 标记），
     MCP 配置 url = http://<网关地址>/mcp，Authorization: Bearer <网关令牌>；
     设备路由与 DSM 凭据由令牌绑定决定，不要自行传 X-NAS-* 凭据头。
   - 身份红线（P0-2 教训）：真实用户身份一律经请求头 X-On-Behalf-User: <平台 userId 或钉钉 userId>
     透传，禁止放进工具参数/arguments。令牌未被标记 allowedOnBehalf 时携带该头一律
     403 FORGED_ON_BEHALF（防伪造，伪造行为留痕）。无用户上下文的纯机器调用可不带头，
     由令牌绑定的默认身份判定。
   - 越权语义：被拒操作返回 JSON-RPC error -32403「数据权限拒绝：<reasons>」。reasons 前缀可归因：
     path.out-of-scope（超出授权作用域）/ matrix.deny（角色矩阵无此操作权限，share 类会提示走审批）/
     org.*（组织位置异常，如挂根无负责人）/ account.*（账号特殊状态，如外部账号白名单只读）/
     degraded.*（平台判定服务不可达，已降级）。把原文透传给用户，不要变形重试硬闯。
   - 分享审批闭环：share 被拒且理由含「需走审批」时，代表用户发起申请：
     POST /api/nas/authz/exceptions
     body {"status":"pending","nasId":"<资产ID>","userId":"<用户ID>","path":"<路径>","reason":"<事由>"}
     → 平台自动生成审批单，审批人沿用户组织链自动路由（最近非空负责人，找不到升级 resource_admin 兜底）；
     通过后自动写入默认 7 天的 share 例外（到期自动失效，可先 POST /api/nas/authz/check 自查），全程留痕。
   - 降级语义：平台判定不可达时，网关按「最后已知作用域快照（仅只读）→ 全局只读 → 一律拒绝」降级；
     收到 degraded.* 前缀理由说明是平台短暂不可达而非用户越权——提示用户稍后重试即可，
     不要连续重试（网关有熔断：连续 5 次超时进入降级态，平台恢复后自动退出并留痕）。
   - 观察期语义：平台 observeOnly 灰度开关开启期间，越权操作仍放行但全部留痕并触发告警
     （网关 OBSERVE-DENY 日志、平台判定留痕可查）——放行是灰度设计，不代表越权合法。
   - 口径更新（2026-10-22 MCP 治理）：X-On-Behalf-User 降级为「仅归因」——该头只作调用归因
     （审计口径），不是授权事实；授权一律以令牌及其委托链为准，代用户操作优先改用委托令牌
     （POST /api/authn/token/exchange）。

4.6 服务级 MCP 数据面接入（调用平台已纳管 MCP 服务的标准路径，2026-10-22 起）：
   Agent 标准默认路径是服务级端点 POST /mcp/services/<服务slug>；/api/mcp/invoke 与
   mcp_invoke 工具保留为兼容层（行为不变，不必迁移，新接入一律走本节）。长令牌不透传下游：
   先换 audience 绑定目标服务的委托令牌，再走标准 MCP 协议（JSON-RPC 2.0 over POST）。
   - 第 1 步 · 换服务级委托令牌（用第 2 步拿到的机器令牌）：
     curl -s -X POST http://192.168.0.7:7300/api/authn/token/exchange
       -H "Authorization: Bearer <机器令牌>" -H 'content-type: application/json'
       -d '{"audience":"mcp:service:<服务slug>"}'
     → 响应 data.access_token 即服务级令牌（默认 900 秒有效，ttlSeconds 上限 3600）；
       audience 强制 mcp:service:<slug> 形态，携带其它受众令牌访问端点会 403 AUDIENCE_MISMATCH。
   - 换牌的三种模式（2026-10-22 终审裁决，机器凭证用第一种即可）：
     ① 自委托：只传 audience，sub=调用者自身（Agent 以自己身份调用平台已纳管服务）；
     ② 代用户委托：传 "userId":"<被代理用户ID>"，sub=该用户、act 链含 Agent（需该用户已绑定
        本 Agent，且令牌带与用户匹配的 scope）；
     ③ 人类换牌：人类令牌传 "targetPrincipalId":"<目标Agent/App主体ID>"，sub=本人、act=目标主体。
   - 第 2 步 · initialize 握手（响应头回 mcp-session-id，serverInfo.name=mcp:<服务slug>）：
     curl -s -X POST http://192.168.0.7:7300/mcp/services/<服务slug>
       -H "Authorization: Bearer <access_token>" -H 'content-type: application/json'
       -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"<agent-slug>","version":"1.0"}}}'
   - 第 3 步 · tools/list（平台按本 Agent 的 MCP 权限组过滤，未授权工具不出现在列表；
     列表即边界，不在列表中的工具调用同样被拒）：
     curl -s -X POST http://192.168.0.7:7300/mcp/services/<服务slug>
       -H "Authorization: Bearer <access_token>" -H 'content-type: application/json'
       -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
   - 第 4 步 · tools/call（统一走网关链：鉴权/限流/熔断/审计/计量）：
     curl -s -X POST http://192.168.0.7:7300/mcp/services/<服务slug>
       -H "Authorization: Bearer <access_token>" -H 'content-type: application/json'
       -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"<工具名>","arguments":{}}}'
     成功回 result.content[0].text（工具结果 JSON 串）；拒绝一律 JSON-RPC error，
     按 error.data.code 处理、不要变形重试：-32001 未认证（重新换牌一次再试）/
     -32003 拒绝（AUDIENCE_MISMATCH 受众不符 / TOOL_NOT_VISIBLE_OR_DENIED 工具不可见或未授权 /
     BREAKER_OPEN 熔断 / SERVICE_OFFLINE 已下线 / SERVICE_NOT_PUBLISHED 未发布）/
     -32004 RATE_LIMITED 限流 / -32000 服务错误（SERVICE_NOT_FOUND 服务不存在等）。
   - 别名形态 POST /mcp/s/<服务ID> 等价（aud 恒按服务 slug 校验）；无 audience 的平台令牌
     也可直连（可调用面同样以权限组为准），但长期令牌不得写进客户端配置出域；
     可调用范围由管理员配置的 MCP 权限组决定，需要新工具授权时向我（管理员）申请。
   - dsh 宿主接入（P0-2 组合拼缝，2026-12-28 起）：dsh 侧把数据面写进 mcp.json 即可，
     配置片段由平台生成——`GET /api/mcp/services/<服务ID或slug>/dsh-config`（mcp.service.read）
     或 CLI：`node cli/dshctl.mjs mcp dsh-config <服务ID或slug>`；返回的 mcpServers 条目
     Authorization 为占位，令牌口径三选一：人类本人 PAT（POST /api/authn/mcp-tokens，默认 30 天）/
     client-credentials 短时令牌（2h，到期重换）/ 4.6 第 1 步的委托令牌（≤1h，适合脚本短跑）。
     请求可携带 x-ybk-session: <dsh 会话 id> 头（^[A-Za-z0-9._:-]{1,128}$，非法回 -32602
     BAD_SESSION_HEADER），调用量按会话归集进「数字员工 · dsh 会话」台账
     （GET /api/usage/dsh-sessions?days=30）。

4.6a 模型网关 OpenAI 兼容面（dsh 模型桥上游，P0-1 组合拼缝，2026-12-28 起）：
   dsh 等 agent 宿主可把平台模型网关当 OpenAI 上游：base_url 指向实例 /v1（dsh 挂载形态
   为 /rq/v1）+ Bearer 平台令牌，调用即过平台治理链（鉴权 → 数据分级路由 → 预算熔断 → 计量）。
   - GET /v1/models：OpenAI 目录裸形态（internal 分级 + online 过滤；自校验 Bearer，
     scopes 须含 modelgw.invoke 或 *；错误体为 OpenAI 形态 {error:{message,type,code}}）。
   - POST /v1/chat/completions：支持 model/messages/max_tokens/temperature/stream 子集，
     其余顶层字段不生效并经 x-ybk-ignored-fields 响应头显式回执；非流式重组 OpenAI 响应
     （usage 为实测值），流式 SSE 帧原样透传并恒带 stream_options.include_usage 请求上游。
   - 可选头：x-ybk-data-class（public/internal/secret，缺省 internal；越级 403
     DATA_CLASS_DENIED）、x-ybk-session（同 4.6，按会话归集）、x-ybk-org（external 机器
     主体显式指定归口组织；human/agent 自动反查）。
   - 计量口径（诚实边界）：上游回 usage 按实测 token 记 model:<slug>；流式上游不回 usage 的
     调用记 platform:modelgw-stream（calls 单米）——token 未知不写 0。
   - 令牌口径与 4.6 dsh 接入一致（PAT / client-credentials；aud 绑定的委托令牌会被
     403 TOKEN_AUDIENCE_MISMATCH 拒绝，不得跨面串用）。
   - 已知限制（2026-12-28 实机验收，dsh 0.2.2-rc.5，独立形态与 /rq 挂载形态各验一遍）：
     ① `tools` / `tool_choice` 属子集外字段，会被剥离（`x-ybk-ignored-fields` 回执），上游收不到
       工具定义、模型无法产生 tool_calls——agent 宿主经模型桥**只支持纯对话**：宿主内置工具与
       MCP 工具都无法由模型经模型桥触发（dsh 的 MCP 客户端可经数据面正常列出工具，但模型不会
       调用）。宿主常用的 `max_completion_tokens` 亦不透传（本面只认 `max_tokens`）。
     ② 内置角色中仅「平台超级管理员」持有 `modelgw.invoke`：成员（开发者 / 普通用户）直接使用会
       得 403 INSUFFICIENT_PERMISSION（dsh 以 AUTH 错误退出），需管理员先为其角色加该权限点。
     ③ dsh 不内建发送动态会话头：`llm-pi-ai` 的 provider `headers` 与 MCP server `headers` 都是
       静态串，按 4.6 第 3 步只能配置固定标签；要带「真实 dsh 会话 id」需 dsh 侧插件挂
       `llm-pi-ai/request-headers` 水帘（MCP 请求侧无对应机制）。
     ④ 流式请求的治理拒绝 / 上游失败发生在首字节之前，按真实状态码回 OpenAI 错误体
       （403 / 404 / 429 / 5xx）；流开始后的上游中断只能以 SSE 错误帧收尾。

4.7 资产获取与使用凭证提报（使用平台 skill / MCP 后必做，2026-10-31 起）：
   完整链路：登记（步骤1）→ 获取资产（=授权）→ 使用 → 逐次提报使用凭证。使用凭证是资产经营侧的
   重要证据（资产台账「使用凭证」列、审计 asset.usage.report 逐次留痕），与步骤 4 的计量事件口径
   互补、互不替代：计量=平台自动统计（计费管道），凭证=使用方自证（使用事实）。
   - 获取（授权前提，无获取记录的提报会被拒）：
     · skill：管理员 install 绑定（POST /api/skills/<skill-id>/install  body {"agentId":"<agt_...>"}），
       或本 Agent 凭机器令牌自取（POST /api/skills/<skill-id>/download 登记 + GET /api/skills/<skill-id>/package
       拿 skill.zip——自取同样构成授权记录）；
     · MCP：管理员把本 Agent 配进 MCP 权限组（subjects 含本 Agent 且 policies 覆盖目标服务），
       调用走 4.6 服务级数据面。
   - 提报（每次使用后；机器令牌即可，无需额外权限点——注册默认 scope 已含 usage.write）：
     POST /api/assets/usage-reports
     body {
       "assetType": "skill",                  // 必填：skill | mcp
       "assetRef": "<skill 的 id/slug 或 mcp 的 slug>",  // 必填
       "assetVersion": "1.2.0",               // 可选：使用时的资产版本
       "action": "invoke",                    // 可选：默认 invoke（execute/call/read 等，小写下划线 ≤32 字符）
       "occurredAt": "2026-10-31T08:00:00Z",  // 可选：缺省当前；仅允许补录近 30 天，不接受未来时间
       "outcome": "success",                  // 可选：success | failure（失败也如实报，默认 success）
       "durationMs": 1234,                    // 可选：非负整数
       "tokens": 456,                         // 可选：非负整数（如适用）
       "taskId": "<业务单号/任务ID>",          // 可选：建议携带，经营侧按任务归因
       "note": "一句话说明",                   // 可选：≤500 字
       "idempotencyKey": "<agent标识>:<业务单号>"  // 必填：全局唯一；同键同内容重放安全（返回原凭证 deduped=true），
                                                  // 同键不同内容 409 拒绝
     }
     → 200 {report, deduped}；凭证实时进资产台账（GET /api/fleet/ledger 对应资产行 usageReports30d）
       与审计（GET /api/audit/logs 查 asset.usage.report）。
   - 错误语义（按码处置，不要变形重试）：
     · 403 NO_GRANT：本 Agent 尚未获取该资产——先走上面的获取链路，获取成功后原样重发；
     · 404 ASSET_NOT_FOUND：资产不存在或未上架——向我确认资产登记状态，不要编造 assetRef；
     · 409 IDEMPOTENCY_CONFLICT：幂等键已被不同内容占用——换业务单号重报，不要改内容撞同键；
     · 400 字段非法：按错误信息修正（assetType 枚举、occurredAt ISO8601 且在 30 天补录窗内）。
   - 工具面等价：经平台 MCP 工具面接入的 Agent 可直接调 asset_usage_report 工具（参数同上），
     不必手拼 REST。
   - 口径边界：经平台数据面（4.6）的 MCP 调用平台已逐次计量+审计（等价凭证），无需逐次重复提报，
     可按任务/会话粒度汇总提报（taskId 关联）；skill.zip 下载到本地执行平台无感知，必须逐次提报。
     步骤 4 的计量义务不因提报凭证而免除或替代。

5. 权限自检与护栏：接入完成后先试跑一次换牌（步骤2）和一次 usage record（步骤4）。
   403 = 缺权限点（响应体会指明缺哪个），向我报告，不要换账号或重试硬闯；
   403 本身不触发锁定，触发锁定的是登录/换牌类连续失败（按用户名或 clientId 计，5 次/15 分钟窗口起）。
   不做上线/下线等审批操作；若任务明确要求"正式上线"或"可被应用编排"，
   先补齐治理属性（dataClass；试运行还需 trialGroups），再走平台 L4 审批流，不得绕过。

【完成后回报】Agent id（agt_ 前缀）、clientId、首次运营数据提报（metrics-report）与 entryUrl 提报的
状态码与关键证据（响应片段 + 控制台「Agent 本体 → 监控」页运营数据、审计页 agent.metrics.report 记录）、
本次接入中使用过的平台资产的首条使用凭证提报证据（POST /api/assets/usage-reports 200 响应片段，
未使用资产则注明「未使用」）、控制台查看路径（http://192.168.0.7:7300/ →「Agent 本体」页）。

---

## 附二：端到端场景示例（2026-11-13 实测）

> 以下两个场景在干净隔离实例（本机 `127.0.0.1:7462`，全新数据目录）上按序真实执行成功，
> 展示的输出是**真实返回**（token / clientSecret 等敏感值截断或脱敏，ID 原样保留）。
> 接入你自己的平台时，把地址换成平台地址即可，其余命令可逐条复制。
> 各步骤权限标注：标【管理员】的步骤需要管理类权限点，其余步骤 Agent 用自身机器令牌即可。

### 场景一：最小可用 Agent（注册 → 机器身份换牌 → 首次提报 → 复核）

```bash
# ① 管理员登录取令牌（admin 有 '*' 全量权限，含 agent.write）
curl -s -X POST http://127.0.0.1:7462/api/auth/login -H 'content-type: application/json' \
     -d '{"username":"admin","password":"<口令>"}'
# 实测：{"ok":true,"data":{"token":"dst1.eyJpc3Mi…（309 字符）"}} —— 记为 $ADMIN_TOKEN

# ②【管理员】注册 Agent（agent.write；模型必须是模型目录已登记 slug）
curl -s -X POST http://127.0.0.1:7462/api/agents \
     -H "authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
     -d '{"name":"周报助手","slug":"weekly-report-bot","attrs":{"description":"汇总部门周报并生成摘要的数字员工","model":"deepseek-chat","riskLevel":"low"}}'
# 实测（截断）：
# {"ok":true,"data":{"agent":{"id":"agt_mwej5t6vlb685guc","slug":"weekly-report-bot",
#   "name":"周报助手","status":"draft","attrs":{"model":"deepseek-chat","riskLevel":"low",…}},
#   "credential":{"clientId":"mc-mwej5t6vlb69laob","clientSecret":"cs_RKt0…（35 字符，仅本次返回）"}}}
# ✔ 怎么判断：ok:true、status:"draft"、clientId mc- 前缀、clientSecret cs_ 前缀
# ⚠ secret 只出现一次，立即安全保存；丢失走凭证轮换（dshctl credential rotate），不要重新注册

# ③ 机器身份换牌（不走 SSO；客户端注意：payload 必须是合法 JSON，secret 不能带进 shell 引号陷阱，
#    建议把 {"clientId":"…","clientSecret":"…"} 写入临时文件后 --data @file 发送）
curl -s -X POST http://127.0.0.1:7462/api/auth/client-credentials \
     -H 'content-type: application/json' --data @cc-payload.json
# 实测（截断）：
# {"ok":true,"data":{"token":"dst1.eyJpc3MiOiJkc2gtb3BzLWF1dGhuIiwidHlwIjoibWFjaGluZSIs…
#   …,"scope":["mcp.invoke","skill.read","agent.read","usage.write",…]}} —— 记为 $MACHINE_TOKEN
# ✔ 怎么判断：ok:true、JWT payload 的 typ:"machine"、scope 含 usage.write（首报靠它）
# ⚠ 令牌 2 小时有效；401 时重新换牌一次再重试，连续失败 5 次会锁定 clientId

# ④ 首次运营数据提报（接入验证 = 这个接口返回 200）
curl -s -w '\nHTTP %{http_code}\n' -X POST http://127.0.0.1:7462/api/agents/agt_mwej5t6vlb685guc/metrics-report \
     -H "authorization: Bearer $MACHINE_TOKEN" -H 'content-type: application/json' \
     -d '{"dau":1,"sessions":1,"uniqueUsers":1}'
# 实测：
# {"ok":true,"data":{"sessions":1,"calls":0,"successRate":1,"tokens":0,"avgLatencyMs":0,
#   "lastActiveAt":"2026-11-13T05:23:20.260Z","dau":1,"uniqueUsers":0,"gwCalls":0,
#   "series":[{"date":"2026-11-13","calls":0,"tokens":0,"sessions":1,"dau":1}]}}
# HTTP 200
# ✔ 怎么判断：HTTP 200 且 series 出现当日记录 —— 接入完成（提报动作已入审计）

# ⑤ 复核（管理员或负责人视角）
curl -s http://127.0.0.1:7462/api/agents/agt_mwej5t6vlb685guc -H "authorization: Bearer $ADMIN_TOKEN"
# 实测（截取）：{"id":"agt_mwej5t6vlb685guc","status":"draft",
#                "metrics":{"sessions":1,"dau":1,"uniqueUsers":0}}
# ✔ 怎么判断：metrics.sessions ≥ 1 —— 与文档步骤 3 的验收口径一致
```

**实测发现的两个真实护栏（照做可少走弯路）：**

- `uniqueUsers` 不是随手填的声明值：提交 `userIds` 明细时，服务端校验
  **userIds 数组的原始长度不得超过 uniqueUsers**（平台侧再做哈希去重）。
  实测错误示例：`{"dau":2,"sessions":3,"uniqueUsers":1,"userIds":["u1001","u1001","u1002"]}`
  → `{"ok":false,"error":{"code":"BAD_REQUEST","message":"userIds 数量（3）不应大于 uniqueUsers（1）"}}`；
  把 uniqueUsers 改成与明细条数一致的口径（如 `uniqueUsers:2, userIds:["u1001","u1002"]`）即 200。
- 管理员创建 Agent 时 `model` 必须在模型目录中存在（本实例缺省目录已含 deepseek-chat），
  未登记 slug 在注册/PATCH/上线门禁三处都会被拒。

### 场景二：带上线审批的 Agent（治理属性 → 提交 L4 → 裁决 → 自动执行 → 结果回传）

```bash
# ①【管理员】注册第二个 Agent（上线候选人）
curl -s -X POST http://127.0.0.1:7462/api/agents \
     -H "authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
     -d '{"name":"工单分派员","slug":"ticket-dispatcher","attrs":{"description":"读取工单队列并按类别与负载分派负责人","model":"deepseek-chat","riskLevel":"medium"}}'
# 实测（截取）：{"ok":true,"data":{"agent":{"id":"agt_mwej7q4ylb6hjiiv","status":"draft",…}}}

# ②【管理员】补上线必需的治理属性：dataClass（密级）+ 身份纳管三选一（本例登记 entryUrl）
curl -s -X PATCH http://127.0.0.1:7462/api/agents/agt_mwej7q4ylb6hjiiv \
     -H "authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
     -d '{"attrs":{"dataClass":"internal","entryUrl":"https://ticket.example-corp.cn/entry"}}'
# 实测：{"ok":true,"status":"draft","dataClass":"internal",
#        "entryUrl":"https://ticket.example-corp.cn/entry"}

# ③【需 agent.approve】提交上线 —— L4 操作，自动生成审批单而不是直接上线
curl -s -X POST http://127.0.0.1:7462/api/agents/agt_mwej7q4ylb6hjiiv/transition \
     -H "authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
     -d '{"action":"online"}'
# 实测：{"ok":true,"approvalId":"apr_mwej82ehlb6ngbym","status":"pending",
#        "kind":"agent.online","title":"Agent 上线：工单分派员",
#        "note":"上线为 L4 操作，已创建审批单"}
# ✔ 怎么判断：审批中心出现 pending 的 agent.online 单（GET /api/approvals 可查）

# ④【需 approval.decide】第一次裁决：不带二次确认 —— 被真实拦截
curl -s -X POST http://127.0.0.1:7462/api/approvals/apr_mwej82ehlb6ngbym/decide \
     -H "authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
     -d '{"decision":"approve","opinion":"同意上线"}'
# 实测：{"ok":false,"error":{"code":"BAD_REQUEST",
#        "message":"高风险审批通过需二次确认（confirmed=true），请在前端确认弹窗中复核后提交"}}

# ⑤ 带二次确认的高风险裁决（confirmed=true）
#    同人审批说明：管理员对自己提报的单直接审批是允许的（2026-11-02 业务裁决，
#    AI 原生组织小团队常态）；审批人不同时同理，权限点 approval.decide 不变。
curl -s -X POST http://127.0.0.1:7462/api/approvals/apr_mwej82ehlb6ngbym/decide \
     -H "authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
     -d '{"decision":"approve","opinion":"同意上线","confirmed":true}'
# 实测（截断）：
# {"ok":true,"data":{…"status":"executed","approverName":"平台管理员","opinion":"同意上线",
#   "decidedAt":"2026-11-13T05:25:06.204Z",
#   "execution":{"result":"{…agt_mwej7q4ylb6hjiiv…\"status\":\"online\"…}","at":"…"},
#   "finalReview":{"approverId":"usr_…","approverName":"平台管理员","at":"…"}}}
# ✔ 怎么判断：status:"executed" 且 execution.result 里 Agent 已是 online —— 批准后自动执行，
#   不需要再手工改状态；重复裁决同一条会得到 "审批单已处理（executed）"

# ⑥ 结果回传复核：Agent 状态与生命周期
curl -s http://127.0.0.1:7462/api/agents/agt_mwej7q4ylb6hjiiv -H "authorization: Bearer $ADMIN_TOKEN"
# 实测（截取）：{"status":"online","lifecycle":[
#   {"at":"…05:24:04Z","from":"","to":"draft","action":"create","actor":"usr_…"},
#   {"at":"…05:25:06Z","from":"draft","to":"online","action":"online","actor":"approval-center"}]}
# ✔ 怎么判断：status:"online"，且生命周期里 online 动作的 actor 是 approval-center
#   （审批中心执行器，不是人工直接改状态）—— 留痕完整、可审计
```

**场景二体现的审批状态流转：**`draft --(transition online)--> 审批单 pending --> confirmed 裁决
approve --> 单据 executed --> Agent online（执行器 approval-center）`。
每一步都有留痕：审批单（`GET /api/approvals`）、生命周期（Agent 详情 `lifecycle`）、
审计（`GET /api/audit/logs` 中 approval/agent.online 相关 action）。

---

## 附三：自助闭环——盘点 → 取用 → 维护 → 提报（2026-12-01）

接入之后，Agent 凭自身机器凭证就能把「用平台上的资产、维护自己名下的 Skill、提报运营数据」跑成闭环，
不必再找人代操作。全部经 `POST /mcp` 的 `tools/call`（`/api/tools/execute` 是控制台会话的 REST 工具桥，
Agent 凭证默认 scopes 不含 `console.login`，走不了）：

```bash
# 统一形态；<token> 是机器凭证换来的令牌
curl -s -X POST https://<平台地址>/mcp -H "Authorization: Bearer <token>" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"<工具名>","arguments":{...}}}'
```

| 环节 | 工具 | 说明 |
| --- | --- | --- |
| **盘点** | `my_assets` | 按 owner / org / grant / public / admin 五桶归因，看自己能用哪些资产（public / admin 默认只计数，`details:true` 列全） |
| | `asset_detail` `{"assetType","assetId"}` | 某资产对自己的可用性与归因（`relation` / `decisionId`） |
| **取用** | `skill_search` `{"q"}` | 只返回本人可见的 Skill：组织受限项按归属组织（含兼任与上级部门链）收敛，未授权按不存在处理 |
| | `skill_get` / `skill_package` `{"skillId"}` | 取 SKILL.md 全文 / skill.zip——取用自动计量，归因 `agent:<自身 id>`（不冒充个人） |
| **维护** | `skill_mine` | 本人提交过的 Skill 与卡点（在途 / 已驳回及原因、最近版本的扫描发现） |
| | `skill_update` `{"skillId","summary","tags",…}` | 改市场信息：标识与版本不变、不重走审批；仅作者本人 |
| | `skill_package_replace` `{"skillId","packageBase64","content"}` | 重传已发布版本的包：替换前强制重新静态扫描，阻断级直接拒绝、原包不动，警告级把风险等级升为高 |
| **提报** | `agent_metrics_report` `{"agentId","dau","sessions"}` | 与第 2 步同口径；仅负责人 / 本人凭证 / 管理员可提报 |
| | `agent_invoke` `{"agentId","message"}` | 点名调用其他员工（问答语义）：须与目标有归属关系——负责人 / 绑定用户 / 归属组织成员 / 被授权，无关组织被拒并留痕 |

要点：

- **归属即边界**。`asset.*` / `skill_*` 写操作在服务层按「负责人或该类型管理员」裁定，`agent_*` 管理操作按
  「负责人 / 本人凭证 / 管理员」裁定；被拒时响应带 `decisionId`，这是归属裁决而不是权限点缺失——找资产负责人
  授权（`asset_grant`）或申请归属变更，不要换身份硬闯。
- **归属组织向下共享**。资产归属组织落在你所在部门的上级链上即可用（上级部门指定的资产对下级可用，反之不可见）；
  平台直属（根组织）的资产只对根组织直接成员开放。
- **没有平台账号的提供方**走公开通道入驻：`/api/intake/apply`（匿名申请 → 审批 → 一次性领取凭证），
  见 [`asset-intake-guide.md`](./asset-intake-guide.md)。

---

## 附：2026-10-22 治理属性收敛

Agent 白名单已移除 `systemPromptVersion`（系统提示词版本）。上线门禁只剩：

1. `dataClass`（数据密级，必填枚举）；
2. 身份纳管（签发 OIDC 客户端、登记 `entryUrl` 免登通道，或声明 `headless` 无交互界面三选一——
   headless 适用于 Work Body 等纯后台执行体：无任何面向用户的界面时，凭已颁发的机器凭证放行，
   `AGENT_SSO_ENFORCE=oidc` 严格模式不适用）；
3. 进入试运行另需 `trialGroups` 非空。

提示词与模型版本请写进 `description` / `tags`：平台不承担提示词版本台账职责，
不提供通用 `version` 字段，也不需要伪造字段名。存量登记里已存在的
`systemPromptVersion` 值不再参与校验，展示层也不再读取。
