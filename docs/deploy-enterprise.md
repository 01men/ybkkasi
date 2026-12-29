# 企业部署与 Agent 一键接入指引

> 适用对象：基于 **DeepSeek Harness（dsh）** 为企业部署本仓库（元冰可 · 企业 AI 资源统一管理平台）的工程师，
> 以及希望把部署/接入工作**直接下达给 dsh 自带 Agent 自动完成**的使用者。
> 日常运维（非部署）的 Agent 指引见 `skills/dsh-ops-admin/SKILL.md`（总控索引）。
>
> 源码仓库：https://github.com/01men/ybkkasi ｜ 在线演示（免部署，5 分钟看完控制台）：https://demo.ybkkasi.com/launch ｜ 产品站：https://ybkkasi.com
> 只想验证能力再决定是否自建：先看演示，再回本文按形态 A 落地。

---

## 一、部署形态与拓扑

| 形态 | 进程 | 说明 | 适用 |
|---|---|---|---|
| A. 独立宿主（默认） | `node src/main.ts` | 一个进程提供 REST 网关 + 控制台 SPA + 41 运维工具桥（含 4 个接入管理工具） | 企业生产最小形态，控制台人工使用 |
| B. dsh 运行时挂载 | `dsh web --patch <overlay>` | 配置将平台数据面挂载至 dsh Web 的 `/rq`；此形态为实验性，需在隔离环境验证 | 需要 Agent 驱动运维的企业 |
| C. 远程 dsh 接入 | 宿主（A）+ 远程电脑 `dsh plugin add` | 远程电脑经插件市场安装本平台，凭**一次性接入码**向宿主申请机器凭证；运维工具全部远程代理到宿主执行（免源码、免共享 data） | 多办公点/多人用 dsh 协作运维同一平台 |

> `cordis.yml` 包含 console 和 dsh bridge，并关闭平台独立 HTTP 监听，目标是在 dsh 进程内提供 `/rq` 入口。不要让独立宿主和 dsh 进程同时使用同一数据目录。

环境要求：Node ≥ 22.6（原生 TypeScript 运行，无构建步骤）；数据落盘在 `--data` 指定目录
（JSON 集合 + SQLite `txnstore.db`）。

---

## 二、人工部署 runbook（形态 A · 可执行 checklist）

> 每一步都给出「命令 + 预期输出」：预期不符即停，按右侧排障列处理后再继续。

### 步骤 0：环境预检

- [ ] `node -v` → **v22.6+**（原生跑 TS，无构建步骤）
      ✘ 低于 22.6：升级 Node 后继续，不要绕过（老版本无法直接执行 src/main.ts）

### 步骤 1：获取代码与依赖

```bash
git clone https://github.com/01men/ybkkasi.git ops-platform && cd ops-platform
npm install                # 预期：无 ERR 结尾；package-lock 未变时秒级完成
```

### 步骤 2：首次启动（基线初始化向导）

```bash
# 生产：口令必须显式指定（不设则随机生成一次性写入 data/admin-initial-password.txt）
export ADMIN_PASSWORD='<强口令>'            # Windows PowerShell: $env:ADMIN_PASSWORD='...'
npm start -- --port 7300 --data ./data
```

> ⚠️ 独立宿主（`src/main.ts`）**默认不向终端打印日志**：cordis logger 的默认 exporter 只做
> 内存缓冲（保留最近 1000 条，供内部诊断），首启横幅「平台基线初始化完成 / 上线三步走 / 控制台地址」
> 都写在缓冲里，`stdout` 只会有 npm 横幅和 SQLite 实验特性警告。**不要以「终端没看到横幅」判定启动失败**，
> 按下面四条验收即可。

- [ ] `curl -s http://127.0.0.1:7300/api/health` → `{"ok":true,"data":{"status":"ok",...}}`
      且 `contract.apiRoutes` 为**正整数**（它是已装配 `/api/` 路由的实时计数，随插件数增减，
      不按字面值比对；字段缺失或为 `0` 才说明装配不全）
- [ ] 数据目录已落盘基线：`ls data/platform~bootstrap.json data/txnstore.db` 两个文件都存在
      （`platform~bootstrap.json` 内含 `mode:"baseline"` 与 `orgName`）
- [ ] `curl -s http://127.0.0.1:7300/api/platform/bootstrap` → `{"ok":true,"data":{"initialPasswordPending":true|false}}`
- [ ] （若未设 ADMIN_PASSWORD）确认 `data/admin-initial-password.txt` 已生成（权限 `0600`），**读完立即转到步骤 4 改密**

### 步骤 2 补充：存储后端选型（默认 JSON · 企业单节点推荐 SQLite）

业务集合存储双形态，**默认 `json` 零配置可跑**；企业单节点建议显式开启 SQLite 后端
（写入即事务、引擎级唯一约束、常驻内存不随记录数增长，决策记录见
`docs/adr-0001-storage-migration.md`）：

```bash
PLATFORM_STORAGE=sqlite npm start -- --port 7300 --data ./data
```

行为要点：

- **首启自动回填**：数据目录已有的 JSON 集合文件（`data/*.json`）整表导入
  `data/collections.db`，JSON 文件保留为回滚源；此后 SQLite 为准，旧文件不再回灌。
- **回退**：`node scripts/storage-export.mjs --data ./data` 把最新数据导出为 JSON
  集合文件，去掉 `PLATFORM_STORAGE` 以默认后端重启即完成回退。
- **例外名单**：`PLATFORM_STORAGE_JSON_KEEP=name1,前缀*` 可让个别集合继续走 JSON
  （一般无需设置）。
- 计量与事务数据（`data/txnstore.db`）与 `oidc-keys.json` 密钥文件不受本开关影响，
  行为与历史版本一致。
- 两种形态都是**单进程**；多节点 HA 需 Postgres 集合后端（二期，见 ADR-0001）。

### 步骤 3：功能验证

```bash
# 登录（预期 `ok:true`，令牌在 `data.token`，另有 `data.refreshToken`）
curl -s -X POST localhost:7300/api/auth/login -H 'content-type: application/json' \
     -d '{"username":"admin","password":"<口令>"}'
# 首启状态（预期 initialPasswordPending=true——口令文件还在服务器时为 true，改密删文件后变 false）
curl -s http://127.0.0.1:7300/api/platform/bootstrap
```

- [ ] 登录返回 token；浏览器打开控制台，登录页出现黄色「首次部署提示」横幅（口令文件未删时）
- [ ] 质量门（隔离实例，不碰生产数据）：`npm run selftest` 全绿、`npm run lint:manifests` 0 红

### 步骤 4：收尾（安全接管）

- [ ] 控制台修改 admin 口令（右上角头像 → 修改密码）
- [ ] 删除服务器 `data/admin-initial-password.txt` → `curl -s http://127.0.0.1:7300/api/platform/bootstrap` 变 `initialPasswordPending:false`，登录页横幅消失
- [ ] （供应链加固，可选但推荐）发布清单验签：

```bash
# 发布方（一次性）：生成密钥对 → 私钥自持，公钥登记平台
node scripts/release-manifest.mjs --generate-key --key-file /secure/release-key.pem
# 管理员侧（一次性）：登记公钥 + 开启强制（顺序不能反，未登记公钥时开启会被拒绝）
curl -X POST localhost:7300/api/update/settings -H "authorization: Bearer <token>" \
     -H 'content-type: application/json' -d '{"releasePublicKey":"<公钥 base64>"}'
curl -X POST localhost:7300/api/update/settings -H "authorization: Bearer <token>" \
     -H 'content-type: application/json' -d '{"requireSignedManifests":true}'
```

### 步骤 5：进程守护（Linux systemd 示例）

```ini
# /etc/systemd/system/ops-platform.service
[Service]
WorkingDirectory=/opt/ops-platform
Environment=ADMIN_PASSWORD=<强口令>
# 连接器网关门禁（缺失则连接器页持续「网关不可用」，探活失败刷审计——测试报告 DEF-02）
Environment=OOMOL_CONNECT_ADMIN_TOKEN=<强口令>
Environment=OOMOL_CONNECT_ENCRYPTION_KEY=<32 字节以上随机串>
# 端口占用守卫：孤儿进程抢占端口会让 restart 静默失效（测试报告 DEF-04），启动前先检测
ExecStartPre=/opt/ops-platform/scripts/guard-port.sh 7300
ExecStart=/usr/bin/node src/main.ts --port 7300 --data /opt/ops-platform/data
Restart=always
```

运维要点：

- **运维铁律**：一律经 `systemctl` 启停服务，禁止绕过 systemd 手工 `node src/main.ts` 拉起
  （孤儿进程抢端口后，`systemctl restart` 会失败或旧进程继续占端口，变更不生效且难以排查）。
- **备份**：冷备整个 `--data` 目录即可（JSON 原子落盘 + SQLite WAL）。资金/计量数据在 `txnstore.db`。
- **升级（v1.1+ 内置更新检查）**：平台默认每 24h 自动向上游 GitHub 仓库发起一次版本检查（可在控制台
  顶栏「平台更新」抽屉或 `dshctl update set` 调整/关闭）；发现新版本时控制台顶栏出现「可更新」徽标，
  并广播 `platform.update.available` 事件（审计留痕）。升级方式按安装形态二选一：
  - **源码检出（source）**：控制台抽屉「一键升级」或 `dshctl update apply --dry-run` 预演后
    `dshctl update apply --reason="…"`（内部执行 `git pull --ff-only` + `npm install`，本地有未提交
    修改会安全失败而非强改），随后 `systemctl restart ops-platform` 生效；先跑 `npm run selftest` 再切换流量。
  - **插件市场安装（bundle）**：在宿主 dsh 侧执行 `dsh plugin update github:01men/ybkkasi`（安装源已自
    01men/ybkk-AIOS 迁移至本仓，2026-10-14），重启 dsh 宿主。
  - Agent 亦可在会话中直接说「检查平台更新」/「升级平台」（`update_status` / `update_check` / `update_apply` 工具）。
- **对外发布**：用 Nginx 等反代 7300 并做 TLS；平台自身按 Bearer 令牌鉴权。
  反代**不在本机**时须配置 `TRUSTED_PROXY_CIDRS`（可信代理白名单，单 IP 或 IPv4 CIDR 逗号分隔）：
  仅命中白名单或回环来源的请求才采信 `x-forwarded-proto` / `x-forwarded-for`（明文口 308 跳转、
  HSTS 与客户端 IP 判定，v1.7.0 I1-3）——不配置时这些转发头按不可信忽略，反代 HTTPS 链路的
  308 跳转与真实来源 IP 不可得。同机反代与隧道（回环来源）无需配置。同批新增
  `HTTP_MAX_BODY_BYTES`（请求体上限，缺省 64MiB）与 `MCP_CALL_TIMEOUT_MS`（MCP 调用超时缺省，
  服务级 callTimeoutMs 优先），详见《协议键中文对照总表》4.1。
- **企业定制**（按需）：钉钉真实连接器（`mode: real` + `apiBase`，控制台「组织与账号 → 三方集成」配置）。
  三方接入支持**同 provider 多主体多实例**：同一钉钉平台可接入多家企业主体（各自一套
  corpId/appKey/appSecret），配置以实例 id 寻址、按 `provider|corpId` 唯一（重复主体拒绝），
  各自独立配置/测试/同步/删除，同步部门按连接器实例隔离归属，登录/绑定可按主体发起。REST 面：
  `POST /api/iam/connectors` 创建实例、`DELETE /api/iam/connectors/:id` 删除实例（权限点
  `iam.connector.write`）；既有 `PUT/POST /api/iam/connectors/:param[/test|/sync]` 中 `:param`
  先按实例 id 解析、失败按 provider 取第一条（enabled 优先），旧调用零改动兼容。配置字段新增
  `name`（主体显示名，登录入口/列表按此区分）与 `targetOrgId`（同步树根挂载部门，空=平台根）。
  OIDC issuer 未声明 `OIDC_ISSUER` 时按请求 Host/X-Forwarded-* 头派生（反代需透传转发头，或显式声明固定锚点，#15）；OIDC 私钥生产建议迁 KMS。
- **内网/限流环境**：更新检查走 GitHub API（未认证限额 60 次/时/IP，可设 `GITHUB_TOKEN` 提额）；
  私有镜像用 `DSH_UPDATE_API_BASE` / `DSH_UPDATE_RAW_BASE` 环境变量覆盖。
- **资金边界**：支付/对公/开票通道为手工过渡态，接入前请阅读 README「三A 资金红线」。

### 最小可用部署示例（2026-11-13 实测：从零到可登录约 2 分钟）

> 把「步骤 0–4」的最短路径串成一条可复制的命令序列。以下每条命令都在干净数据目录上
> 实际执行成功，注释里的输出是**真实返回**（token 等敏感值仅截断/脱敏）；每步都给出
> 「怎么知道这步成功了」。端口用 7462 仅为避开本机占用，换成任意空闲端口等价。

```bash
# 前置：node -v ≥ 22.6；依赖已安装（npm install 无 ERR 结尾）

# 1) 启动（数据目录指向全新空目录；口令必须显式指定）
export ADMIN_PASSWORD='<强口令>'
node --experimental-strip-types src/main.ts --port 7462 --data /tmp/ybk-deploy-demo/data
#    等价 npm 入口：npm start -- --port 7462 --data /tmp/ybk-deploy-demo/data
#    ⚠ 独立宿主默认不向终端打印日志（cordis logger 只做内存缓冲）——终端里看不到
#      启动横幅不代表失败，用下面第 2 步的 HTTP 断言与数据目录落盘文件判断
#      （同「步骤 2」的四条验收口径）。失败常见原因：端口被占（先换端口）、
#      data 目录非空（平台按已有实例保护，不覆盖，见第五节护栏）

# 2) 健康检查（另开一个终端）
curl -s http://127.0.0.1:7462/api/health
#    实测输出（截断；apiRoutes 是当日实测值，随插件数变化，勿按字面比对）：
#    {"ok":true,"data":{"status":"ok","time":"2026-11-13T05:22:16.988Z",
#     "contract":{"apiRoutes":499,...}}}
#    ✔ 怎么判断：ok:true 且 status:"ok" 且 contract.apiRoutes 为正整数
#      —— REST 网关与路由契约已就绪（结构判据，任意插件数下同样成立）

# 3) 首启状态
curl -s http://127.0.0.1:7462/api/platform/bootstrap
#    实测输出：{"ok":true,"data":{"initialPasswordPending":false}}
#    ✔ 怎么判断：显式设置过 ADMIN_PASSWORD 时为 false，说明服务器上没有初始口令文件残留；
#      若不设 ADMIN_PASSWORD 启动则为 true —— 按「步骤 4」改密并删除
#      data/admin-initial-password.txt 后再查，应变为 false

# 4) 管理员登录
curl -s -X POST http://127.0.0.1:7462/api/auth/login \
     -H 'content-type: application/json' \
     -d '{"username":"admin","password":"<强口令>"}'
#    实测输出（截断）：
#    {"ok":true,"data":{"token":"dst1.eyJpc3MiOiJkc2gtb3BzLWF1dGhu…（309 字符）"}}
#    ✔ 怎么判断：ok:true 且 token 以 dst1. 开头；此后调任意 /api 带
#      Authorization: Bearer <token>（令牌有效期见响应内 exp）
#    ✘ 返回 ok:false：先确认口令就是本次启动设置的 ADMIN_PASSWORD（实例按数据目录
#      隔离，不同目录各有各的口令）

# 5) 收尾验证
#    浏览器打开 http://127.0.0.1:7462/ → 控制台登录页 → admin 登录进工作台即部署完成；
#    换用 SQLite 后端 / systemd 守护 / 反代 TLS 等进阶配置，按正文对应小节叠加即可。
```

最小配置清单（就这三项，其余全部有缺省）：

| 配置 | 值 | 说明 |
|---|---|---|
| `ADMIN_PASSWORD` | 强口令 | 不设则随机生成一次性口令写入 `<data>/admin-initial-password.txt`（读完立即改密） |
| `--port` | 如 7462 | 缺省 7300 |
| `--data` | 全新空目录 | 数据落盘（JSON 集合 + SQLite `txnstore.db`）；目录非空视为已有实例，平台拒绝覆盖 |

## 三、dsh 运行时接入（形态 B，启用 Agent 运维）

此形态为实验性，先使用独立的数据目录验证。已安装 dsh 时可使用插件包：

```bash
dsh plugin --profile web add github:01men/ybkkasi
```

> **已修（2026-12-27 实测）：上面这条命令装完即可挂载。**
> 此前的失败形态是安装成功（`dsh-enterprise-ops 1.6.0`）但 dsh 启动报 `27 entries did not activate`，
> 每条都是 `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`。原因是入口为 `packages/*/src/index.ts`，
> Node 不允许对 **`node_modules` 下的 `.ts`** 做类型剥离。现仓库随包预编译了同级 `.js` 入口
> （`packages/*/src/*.js`，`npm run build` 生成，仅类型擦除），`cordis.patch.yml` 26 条与各包 `exports`
> 均已指向 `.js`。实测（dsh 0.2.2-rc.5 / Node 22.23.4）：启动无未激活条目，`/rq`、`/rq/api/health`、
> `/rq/docs` 均 200。源码挂载仍可用，适合需要调试源码的场景。

源码挂载需要可运行的 deepseek-harness 检出、同一个 cordis 实例，并将 `cordis.yml` 的 `<PROJECT_ROOT>` 替换为本仓库的 `file://` 绝对 URL（路径含空格或非 ASCII 字符也需要 URL 编码）。可在本仓库根目录生成 overlay：

```bash
node --input-type=module -e '
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const root = pathToFileURL(process.cwd()).href.replace(/\/$/, "");
writeFileSync("/tmp/ops-overlay.yml", readFileSync("cordis.yml", "utf8").replaceAll("<PROJECT_ROOT>", root));
'
# 在 deepseek-harness 检出中启动，并验证 /rq 控制台及实际可用工具
pnpm dsh web --patch /tmp/ops-overlay.yml
```

源码模式下须确保本仓库的 `@deepseek-ai/cordis` 与 dsh 使用同一实例；会话卡片的浏览器代码如有改动，需要重新构建。不要让多个进程同时使用同一数据目录。运维手册见 `skills/dsh-ops-admin/SKILL.md`。

### 3.1 让 dsh 会话被平台治理（模型桥 + 工具面 + 会话归集，2026-12-28 起）

挂载只解决「控制台进 dsh」；本节把 dsh 会话里的**模型与工具调用**收进平台的权限/预算/计量链——
这是「管理员管得住成员用什么」的落地路径。三步配方（详细协议见 [agent-onboarding.md §4.6/§4.6a](agent-onboarding.md)）：

1. **模型桥**：dsh 模型配置 `base_url` 指向实例 `/v1`（挂载形态 `/rq/v1`），`api_key` 用个人接入令牌
   （控制台「我的接入」签发 PAT，仅限本人，默认 30 天；机器实例用 client-credentials 2h 令牌）。
   前提：令牌所属主体须持有 `modelgw.invoke`——内置角色里只有「平台超级管理员」具备，成员使用前
   需管理员为其角色加该权限点。先 `GET /v1/models` 验证目录可见，再 `POST /v1/chat/completions`
   （流式/非流式均可）——每次调用过平台的数据分级路由与预算熔断，token 实测入账。
2. **工具面**：`node cli/dshctl.mjs mcp dsh-config <服务ID或slug>` 生成 mcp.json 片段粘进 dsh 的
   MCP 配置（或在控制台 MCP 服务详情取）；tools/list 按调用方权限组过滤，tools/call 过网关链。
3. **会话归集**：两端调用头带 `x-ybk-session: <dsh 会话 id>`，控制台「数字员工 · dsh 会话」页
   （`GET /api/usage/dsh-sessions`）即按会话聚合调用量、tokens 与成本参考。

> **实机验收口径（dsh 0.2.2-rc.5，2026-12-28）**：三步中的「模型桥对话」「MCP 工具列出」「会话
> 归集」在独立形态与 `/rq` 挂载形态下均已用真实 dsh 跑通。三点须提前知道：① 模型桥目前不透传
> `tools`，宿主经模型桥只做纯对话，模型不会调用工具（含 MCP 工具）；② 成员角色默认没有
> `modelgw.invoke`；③ dsh 侧只能配置静态 `x-ybk-session`，带真实会话 id 需 dsh 插件。细节与
> 建议见 [agent-onboarding.md §4.6a](agent-onboarding.md)。

验收（结构判据，任何实例照做应得同样结果）：

```bash
# 无令牌应 401（OpenAI 错误体 MISSING_API_KEY）
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:7300/v1/models
# 带 PAT 应 200 且 object=list
curl -s http://127.0.0.1:7300/v1/models -H "Authorization: Bearer <PAT>" | head -c 120
# 会话归集：调用后台账出现 dsh-session:<id> 行（usage.read）
curl -s "http://127.0.0.1:7300/api/usage/dsh-sessions?days=1" -H "Authorization: Bearer <PAT>"
```

---

## 四、远程 dsh 接入（形态 C：插件市场安装 → 接入码 → 自动申请凭证）

适用：其他电脑的 dsh 经 `dsh plugin --profile web add github:01men/ybkkasi` 安装本平台后，
不知道如何配置宿主签发的凭证/口令。整个流程**无需在远程电脑手工编辑任何配置文件**。

> 前提已成立（2026-12-27 实测）：该安装形态在 dsh 0.2.2-rc.5 上可装可挂
> （见第三节的修复说明）。

### 4.1 宿主侧：签发一次性接入码（管理员，控制台或 CLI）

```bash
# 控制台：登录 → 左侧「平台 → 平台接入」→ 创建接入码（选模板/TTL/备注，码仅展示一次）
# 或 CLI：
DSHCTL_URL=http://宿主IP:7300 DSHCTL_USER=admin DSHCTL_PASS=*** \
  node cli/dshctl.mjs connect code --template=operator --ttl=15 --remark="研发部小王"
```

权限模板（= 接入后远程客户端的权限边界）：

| 模板 | 权限 |
|---|---|
| `readonly`（默认） | 全部查询类权限点（list/get/metrics/logs） |
| `operator` | 只读 + MCP/Skill/Agent/应用运维与审批决策；**不含**账号与凭证管理，也不含任务执行（认领走 `executor`） |
| `executor` | 只读 + `exec.write` 任务认领/执行 + `usage.write` 用量自报；不含账号与凭证管理——供远程 dsh/Agent 作为**执行方**接入 |
| `full` | 全部权限（`*`），仅可信环境使用 |

### 4.2 远程电脑：两条接入通道（任选其一）

```text
① Agent 通道（推荐）：在 dsh 界面直接对 Agent 说
   「接入宿主平台，地址 http://<宿主IP>:7300，接入码 <enr_…>」
   Agent 将调用 connect_setup 工具自动完成申请，并把 37 个运维工具切换为远程执行。

② 配置页通道：浏览器打开 http://127.0.0.1:7390（远程电脑本机，插件启动时自动监听）
   填写宿主地址 + 接入码 → 「申请接入」；后续随时可在此页更新配置、测试连接或断开。
   已有机器凭证（mc-/cs_ 开头）时切换到「已有机器凭证」页签直接配置。
```

### 4.3 验证与运维

- 远程侧：Agent 执行 `connect_status`（应显示 remote 模式、令牌有效）、`agent_list`（返回宿主数据）。
- 宿主侧：控制台「平台接入 → 已接入客户端」出现该电脑（名称/模板/主机名/最近使用）。
- 回收：宿主侧「禁用客户端」（原因必填留痕）→ 联动吊销全部机器令牌，远程工具调用立即 401；
  远程侧 `connect_reset` 仅清除本机凭证。
- 安全基线：接入码只存哈希（创建时一次性展示）、一次性消费、TTL 可配（默认 15 分钟）、
  按来源 IP 失败锁定（15 分钟窗口 5 次）；机器凭证等价口令仅存远程本机（0600）；
  客户端工具代理走宿主 `/api/tools/execute`，逐工具做 RBAC 校验并全程审计。

### 4.4 常见问题

| 现象 | 处置 |
|---|---|
| connect_setup 报「接入码无效」 | 码已用/过期/作废（一次性消费）；宿主侧重新创建 |
| 报「宿主服务不可达」 | 检查宿主监听 0.0.0.0 与防火墙；地址带 `http://` 与端口 |
| 工具执行报 403 缺权限点 | 权限模板不足；宿主侧禁用客户端后用更高模板接入码重新接入 |
| 禁用后远程仍显示已配置 | 本机凭证仍在但已失效；远程侧执行 `connect_reset` 清除 |

---

## 五、Agent 一键下达指引（可直接整段粘贴给 dsh 自带 Agent）

> 使用方法：把下面整段指令发给 dsh Agent，替换 `<...>` 占位符；Agent 将自行完成部署与验证并回报结果。
> 生产环境请先人工确认占位符与口令强度；指令内置护栏（禁演示数据、不覆盖已有数据目录、高危操作走审批）。

```text
【任务】在 <目标服务器，如 10.0.0.5 或本机> 上部署「元冰可 · 企业 AI 资源统一管理平台」并完成验证。
仓库：<git 克隆地址，如 git@github.com:01men/ybkkasi.git>；部署目录：<如 /opt/ops-platform>；
监听端口：<7300>；管理员口令：<ADMIN_PASSWORD 强口令>；部署后是否接入 dsh 运行时：<是/否>。

【执行步骤】
1. 环境检查：确认 Node ≥ 22.6（node -v）。不满足则停止并回报，不要自行升级系统 Node。
2. 获取代码：克隆（或若目录已存在则 git pull）到部署目录；记录当前 commit hash。
3. 安装依赖：npm install。
4. 生产初始化：设置 ADMIN_PASSWORD 环境变量；以 --port <端口> --data <部署目录>/data 启动
   （优先用 systemd/PM2 守护）。铁律：绝不设置 DEMO_SEED=1；若 data/ 目录已存在且非空，
   视为已有实例——停止并请求人工确认，不得覆盖。
5. 健康验证（全部通过才算成功）：
   a. GET / 返回 200；
   b. POST /api/auth/login（admin + 口令）返回 token；
   c. GET /api/overview（Bearer token）返回 200；
   d. npm run selftest 全部通过（exit=0）；npm run lint:manifests exit=0 且末行
      「清单校验：N/N 通过；场景图谱：M/M 通过」两处 N/N、M/M 分子分母相等
      （参考值：v1.6.0 为 123/123 与 14/14；数字会随插件增减变化，以实跑输出为准，不要按字面比对）。
6.（可选，仅当"接入 dsh"=是）按仓库 docs/deploy-enterprise.md 第三节生成 overlay 并以
   pnpm dsh web --patch 启动，在隔离数据目录中验证 /rq；不得让两个进程同时共享 data/。
7. 回报：commit hash、服务地址、admin 首登是否成功、自测结果、初始口令交付方式（不得明文贴在公开渠道）。

【护栏】
- 一切高危操作（下线/吊销/删除）必须走平台审批单并留痕，不得绕过；
- 只读命令可自由执行；仅对明确支持预演的命令使用 --dry-run，其他命令不得假设该参数能阻止写入；
- 部署完成后建议立即改掉 admin 初始口令并创建企业自有账号（参考 skills/dsh-ops-iam）。
```

## 六、验收清单

- [ ] `GET /` 200，控制台可登录（admin + `ADMIN_PASSWORD`）
- [ ] `npm run selftest` 全绿、`npm run lint:manifests` 0 红
- [ ] 生产数据目录**不含**演示数据（`data/iam~users.json` 无 ops/hr/dev 等演示账号）
- [ ] `GET /api/platform/bootstrap` 返回 `initialPasswordPending:false`（初始口令已接管收尾）
- [ ] （形态 B）dsh web 启动且 Agent 能回答 `dshctl mcp list` 类问题
- [ ] （形态 C）远程电脑 `connect_status` 显示 remote 模式；宿主「平台接入」页可见该客户端
- [ ] 备份策略就位（data/ 目录定时冷备）
- [ ] admin 初始口令已更换，演示口令 `Ybk@2026` 无法登录
- [ ] （可选供应链加固）`GET /api/update/status` 显示 `releaseKeyConfigured:true`

---

## 七、部署完之后

跑通了只是开始。下面三件事按顺序做，能少走两周弯路：

1. **先接资产台账，别急着接权限。** 把现有 MCP / Skill / Agent / 模型网关登记进 `/api/assets/inventory`，
   看清「谁在用什么」。没有这张底账，后面的权限和成本归因都是猜。
2. **再开成本归因。** 部门 × Agent × Skill 三维从空开始算，历史账单追不回来，越早开始曲线越有意义。
3. **最后收权限。** 拿着前两步的实际调用记录去收，比凭设计文档拍权限点可靠得多。

部署过程中卡住、文档与实跑不一致、或者哪一步的验收项写得不清楚——直接开 issue，
说明步骤号和实际输出：

- 部署/接入问题：https://github.com/01men/ybkkasi/issues
- 设计取舍与场景讨论：https://github.com/01men/ybkkasi/discussions
- 还没部署就想先看效果：https://demo.ybkkasi.com/launch （免安装，静态介绍页）
