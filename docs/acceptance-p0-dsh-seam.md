# P0 组合拼缝批次 · 功能清单与验收标准

> 批次：2026-12-28 · 4 个提交（`583a742` → `82b3269`，本地未推送）
> 主题：让 dsh 会话里的模型与 MCP 调用收进平台的权限 / 预算 / 计量链
> 口径：REST 路由 521→**523**、自检断言 2038→**2061**、MCP 工具 **111**、权限点 **97**（均以实例实测为准）

---

## 一、功能与服务清单

### A. modelgw OpenAI 兼容面（P0-1）

| # | 功能 | 端点 / 入口 | 权限 | 关键文件 |
|---|------|------------|------|---------|
| A1 | OpenAI 目录（裸形态，internal 分级 + online 过滤） | `GET /v1/models` | 自校验 Bearer，scopes 须含 `modelgw.invoke` 或 `*` | `packages/plugin-modelgw/src/openai-compat.ts` |
| A2 | 非流式补全（OpenAI 响应重组，实测 usage 透传） | `POST /v1/chat/completions`（`stream` 缺省） | 同上 | 同上 |
| A3 | 流式补全（上游 SSE 帧原样透传） | `POST /v1/chat/completions`（`stream:true`） | 同上 | `ModelGatewayService.invokeStream()`（`index.ts`） |
| A4 | CORS 放行扩展到 `/v1/*`（与 `/api/*` 同一 `corsAllowOrigins` 配置） | — | — | `packages/platform-core/src/http.ts` |
| A5 | 治理链全量复用：分级路由 → 预算熔断 → 计量（协议翻译层零闸门复制） | 内部 | — | `invoke` / `invokeStream` 同链 |

**可选请求头**：`x-ybk-data-class`（public/internal/secret，缺省 internal）、`x-ybk-session`（见 C）、`x-ybk-org`（external 机器主体显式指定归口组织）。
**令牌口径**：人类本人 PAT（默认 30 天）/ client-credentials（2h，到期重换）；aud 绑定的委托令牌一律 403。
**支持字段**：`model/messages/max_tokens/temperature/stream`；其余顶层字段不生效，经 `x-ybk-ignored-fields` 响应头显式回执。

### B. MCP 数据面 dsh 接入（P0-2）

| # | 功能 | 端点 / 入口 | 权限 | 关键文件 |
|---|------|------------|------|---------|
| B1 | dsh `mcp.json` 接入片段生成（URL 经 externalBase 感知 `/rq` 挂载；含三口径令牌指引） | `GET /api/mcp/services/:id/dsh-config`（id 或 slug 均可） | `mcp.service.read` | `packages/plugin-console/src/routes/mcp.ts` |
| B2 | CLI 同款命令 | `dshctl mcp dsh-config <id或slug>` | 同上（令牌） | `cli/dshctl.mjs` |
| B3 | 附带修复：PAT mcpServers 配置在 `/rq` 挂载形态下 URL 丢前缀 | `POST /api/authn/mcp-tokens` 响应 | — | `routes/authn.ts` |

### C. dsh 会话维度台账（P0-3）

| # | 功能 | 端点 / 入口 | 权限 | 关键文件 |
|---|------|------------|------|---------|
| C1 | 会话归集头（格式 `^[A-Za-z0-9._:-]{1,128}$`，helper 单点收敛） | 请求头 `x-ybk-session` | — | `platform-core/src/http.ts`（`sessionContextOf`） |
| C2 | 模型调用按会话落账（contextId=`dsh-session:<id>`，与 A2A 协作链前缀区分） | `/v1/chat/completions` | — | `openai-compat.ts` → `usage.contextId` |
| C3 | MCP 工具调用按会话落账（additive 透传链） | `/mcp/services/:slug` | — | `mcp-dataplane.ts` → `InvokeCaller.contextId` → `plugin-mcp recordCall` |
| C4 | 会话聚合查询（主体/资源/事件/调用/tokens/成本/首末活跃） | `GET /api/usage/dsh-sessions?days=30` | `usage.read` | `plugin-usage/src/index.ts`（`dshSessions()`）+ `routes/usage.ts` |
| C5 | 控制台页面「数字员工 · dsh 会话」（聚合表 + 汇总条 + 接入配方卡，三语） | `#/workforce` | `usage.read`（nav 可见性） | `public/js/pages/workforce.js` + `app.js` |

### D. 文档与口径（配套交付）

README 中/en/ja「接入 dsh」治理路径段 · `docs/deploy-enterprise.md` §3.1（三步配方 + 结构验收）· `docs/agent-onboarding.md` §4.6 dsh 段 + §4.6a（OpenAI 面协议）· `docs/ARCHITECTURE.md` 接入面表新增 OpenAI 行 · ja README §2.3 指标表去固定化 · CHANGELOG Unreleased 小节。

---

## 二、验收标准

### 2.1 门禁级（机器断言，一轮全跑）

| 门禁 | 通过标准 |
|------|---------|
| `node scripts/selftest.mjs` | **2061/2061 全绿**（本批新增 23 条，含落地页断言数防漂移自校验） |
| `npm run lint:manifests` | 契约比对 **0 红**（路由 代码 537 / 清单 558 双向对账） |
| `npm run lint:boot-order` / `lint:cjk` / `lint:i18n` | 0 错误 / 0 缺失（三语词典齐套） |
| `npm run test:contracts` / `test:cli` | 19/19 / 全过 |
| `node scripts/check-docs-consistency.mjs` | 85 处文档端点引用 0 未匹配 |
| `npm run build` | exit 0，`packages/*/src/*.js` 产物与 `.ts` 同步 |

### 2.2 A · OpenAI 兼容面

| 编号 | 验收项 | 操作 | 通过标准 |
|------|--------|------|---------|
| A-V1 | 匿名拒绝 | `curl -s -o /dev/null -w '%{http_code}' <实例>/v1/models` | `401`，错误体 `{error:{code:"MISSING_API_KEY"}}` |
| A-V2 | 坏令牌拒绝 | 同上 + `Authorization: Bearer dst1.bogus.sig` | `401` + `INVALID_API_KEY` |
| A-V3 | 目录可用 | `GET /v1/models` + 合法 PAT | `200`，`object:"list"`，`data[]` 含在线模型，`owned_by` 为登记 provider |
| A-V4 | 非流式全链 | `POST /v1/chat/completions`（指向 stub 模型，带 `top_p`） | `200`：`object:"chat.completion"`、`choices[0].message.content` 为上游原文、`usage` 为实测值；响应头 `x-ybk-ignored-fields` 含 `top_p` |
| A-V5 | 流式全链 | 同上 + `"stream":true` | `200` + `content-type: text/event-stream`；帧序列含 `delta` 帧、`usage` 帧、`data: [DONE]` |
| A-V6 | 计量落账 | A-V4/V5 后 `GET /api/usage/events?resource=model:<slug>` | 存在事件，meters 含实测 `input_tokens`/`output_tokens` |
| A-V7 | 无 usage 诚实口径 | 流式上游不回 usage（或断其末帧） | 调用不失败；事件记在 `platform:modelgw-stream`、meters 仅 `calls:1`，**token 米缺失**（无假 0） |
| A-V8 | 越级锁死 | `x-ybk-data-class: secret` 打 public 级渠道 | `403` + `DATA_CLASS_DENIED` |
| A-V9 | 模型不存在 | `model:"ghost"` | `404` + `MODEL_NOT_FOUND`（不造假 completion） |
| A-V10 | 委托令牌防串用 | 用 aud=`mcp:service:<slug>` 的令牌打 `/v1/*` | `403` + `TOKEN_AUDIENCE_MISMATCH`（P1-07 口径） |
| A-V11 | 预算熔断生效 | 配置 block 预算至超限后调用 | `429` + `QUOTA_EXCEEDED`，上游零调用 |

### 2.3 B · MCP 数据面接入

| 编号 | 验收项 | 操作 | 通过标准 |
|------|--------|------|---------|
| B-V1 | 片段生成（按 id） | `GET /api/mcp/services/<id>/dsh-config` | `200`：`mcpServers.<slug>.url` 以 `/mcp/services/<slug>` 结尾（挂载形态含 `/rq` 前缀）；`tokenGuide` 三键齐备 |
| B-V2 | slug 寻址等价 | 同上换 `<slug>` | `200` 且 `service.id` 一致 |
| B-V3 | 不存在服务 | `<slug>=no-such-svc` | `400`（不泄露内部状态） |
| B-V4 | CLI 可用 | `node cli/dshctl.mjs mcp dsh-config <slug> --output json` | 输出可解析 `mcpServers` JSON + 三行令牌指引 |
| B-V5 | 无权限拒绝 | 无 `mcp.service.read` 令牌调 B1 | `403 FORBIDDEN`（audit 留痕） |

### 2.4 C · 会话归集台账

| 编号 | 验收项 | 操作 | 通过标准 |
|------|--------|------|---------|
| C-V1 | 模型侧归集 | A-V4/V5 请求带 `x-ybk-session: <id>` | `/api/usage/dsh-sessions` 出现 `dsh-session:<id>` 行：`calls=2`、tokens 等于两次实测之和、`subjects` 含 `user:<...>`、`resources` 含 `model:<slug>` |
| C-V2 | 工具侧归集 | `POST /mcp/services/<slug>`（tools/call）带同款头 | 调用成功（网关链不变）；聚合行 `resources` 含 `mcp:<slug>` |
| C-V3 | 非法头拒绝 | `x-ybk-session: "bad sess!"` 分别打 `/v1` 与数据面 | `/v1`：`400 BAD_SESSION_HEADER`；数据面：HTTP 200 + JSON-RPC `-32602` + `data.code=BAD_SESSION_HEADER` |
| C-V4 | 控制台页 | 登录后访问 `#/workforce` | 页面 200、表格与 C-V1 数据一致、空态显示接入配方卡；en/ja/fr 切换正常 |
| C-V5 | 前缀隔离 | 同窗口存在 A2A 协作链数据 | `dsh-sessions` 只含 `dsh-session:` 前缀事件，A2A contextId 不混入 |

### 2.5 端到端（dsh 实机三步，见 `docs/deploy-enterprise.md` §3.1）

1. dsh 模型配置 `base_url=<实例>/v1`（挂载形态 `/rq/v1`）+ PAT → 会话内对话正常，控制台用量/预算可见增量；
2. `dshctl mcp dsh-config` 片段粘入 dsh `mcp.json` → dsh 会话可列出**且仅列出**权限组授权的工具；
3. 两端带 `x-ybk-session` → 「数字员工 · dsh 会话」页出现该会话行，调用数/tokens/成本随用随涨。

---

## 三、已知边界与待办（诚实声明）

1. **未修的上游隐性 bug（已记录 CHANGELOG）**：`resolveUnifiedPrincipal` 的 orgOf 按 `kind='user'` 分支匹配而 human 主体 kind=`'human'`——人类主体 `unified.orgId` 历史上从未解析成功；本批新代码沿用 uhp L941 的 iam/resourceCore 反查兜底，未动冻结面。建议单独立项修 `platform-core/src/principal.ts`。
2. 流式上游不回 usage 的调用只记 calls（token 不可知），成本穿透报表中该部分不参与模型维度折算——设计使然，非缺陷。
3. 平台无机器长效 key 机制：dsh 机器实例令牌 2h 到期需重换（文档已明示，属 A5 口径而非缺口）。
4. 4 个提交未推送；工作区留有会话前已存在的 `package-lock.json` 改动与未跟踪目录（`.agents/`、`PPT/`、`skills-lock.json`），未纳入本批。

---

*验收环境基线：Node ≥ 22.6，stub 上游模型（selftest 内置同款）；独立实例默认 `http://127.0.0.1:7300`，dsh 挂载形态一律带 `/rq` 前缀。*
