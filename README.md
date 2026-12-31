<p align="center">
  <img src="ybk-mark-128.png" width="72" alt="元冰可标志">
</p>

<h1 align="center">元冰可 AIOS</h1>

<p align="center"><strong>元冰可 AIOS —— 数字员工的公司：任务、审批、预算、审计，一个控制台管住。</strong></p>
<p align="center">YuanBingKe AIOS (YBK ASI) — the company for your digital employees: tasks, approvals, budgets, audit in one control plane.</p>
<p align="center">面向企业的 AI 运行与治理平台 · 支持自主部署 · 基于 dsh / cordis 插件体系</p>

<p align="center">
  <a href="https://github.com/01men/ybkkasi/actions/workflows/quality-gate.yml"><img src="https://github.com/01men/ybkkasi/actions/workflows/quality-gate.yml/badge.svg?branch=main" alt="主分支质量检查状态"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT 许可证"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-%E2%89%A522.6-339933" alt="Node.js 22.6 或更高版本"></a>
  <a href="https://star-history.com/#01men/ybkkasi&Date"><img src="https://api.star-history.com/svg?repos=01men/ybkkasi&type=Date" alt="Star History" width="120"></a>
</p>

<p align="center">
  <strong>简体中文</strong> · <a href="docs/i18n/en/README.md">English</a> · <a href="README.agent.md">Agent</a>
</p>

<p align="center">
  <a href="https://demo.ybkkasi.com/"><strong>在线体验</strong></a> ·
  <a href="#三步上手">三步上手</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#接入-dsh">接入 dsh</a> ·
  <a href="#面向-agent-和开发者">Agent 接入</a> ·
  <a href="docs/deploy-enterprise.md">部署指南</a> ·
  <a href="#联系我们">联系我们</a>
</p>

[![元冰可控制台：查看用量与成本，数据为演示数据](packages/plugin-console/public/launch/img/20-usage-cost.jpg)](https://demo.ybkkasi.com/)

> **一句话**：模型、数据、知识库、Agent 都是新的生产资料，但旧的生产关系（谁拥有、谁调配、谁分账）不换，堆再多工具也释放不出生产力——为什么，以及元冰可怎么解，见[设计理念](#设计理念)。

## 三步上手

| 步骤 | 你要做的事 | 平台里的对应物 |
| --- | --- | --- |
| **1 · Goal 定目标** | 把业务目标拆成项目与任务，挂到组织名下 | 执行中枢的目标血缘：目标 → 项目 → 任务；派单受控、交付有验收记录 |
| **2 · Hire 招数字员工** | 数字员工登记主组织与真人主管，绑定技术 Agent | 数字员工名册与状态（在职 / 离岗）、权限矩阵、生命周期 |
| **3 · Run 跑起来** | 唤醒任务、控审批与预算，事后算账留痕 | 任务唤醒与执行记录、审批中心、模型渠道预算、用量与成本、审计日志 |

想先看效果，直接开[在线演示 demo.ybkkasi.com](https://demo.ybkkasi.com/)。

## 快速开始

先选一条路。**只想看效果的话不用装任何东西**；想在本机跑起来，最短的是 Docker 一条命令。

| 你的目的 | 入口 | 说明 |
| --- | --- | --- |
| 先看控制台长什么样 | [demo.ybkkasi.com](https://demo.ybkkasi.com/) | 免登录只读演示，0 安装 |
| 本机拉起只读演示实例 | `docker compose up -d`（见下） | 一条命令，自动构建镜像，需已装 Docker |
| 作为 dsh 插件接入 | `dsh plugin --profile web add github:01men/ybkkasi` | 需已有 dsh `web` profile；装完即可挂（v1.7.0 起已修） |
| 源码跑独立实例（开发 / 二次开发） | `npm ci && npm start` | 需 Node.js ≥ 22.6 |

> **本仓库不发布到 npm，这是刻意选择，不是遗漏。** `package.json` 里设了 `private: true`，
> `installMode` 是 `source`：运行需要 Node ≥ 22.6（原生执行 TypeScript，无构建步骤）、
> 内置 `node:sqlite`、并装配 30 个 cordis 插件。发包只解决「registry 上有没有」，
> 不解决「装完能不能跑」，反而会造出一个能 `npm i`、起不来的包。
> 因此安装入口只有上表四条。副作用是 Glama / mcp.so / Smithery / npm 这些靠「自助验证到包」
> 收录的 MCP 目录无法建立条目——完整的原因、影响与取舍见
> [98 个 MCP 工具，四个 MCP 目录里一个都搜不到](https://ybkkasi.com/blog/mcp-directory-404/)。

本地使用 Docker Compose 启动一个只读演示实例：

```bash
git clone https://github.com/01men/ybkkasi.git
cd ybkkasi
docker compose up -d
```

打开 [http://localhost:7300](http://localhost:7300)。演示模式会让访客访问实例的只读数据，请仅在隔离的演示环境使用，不要接入真实业务数据。

作为 dsh 插件接入（`web` profile）。入口已随仓库预编译为 `.js`（提交时用 `npm run build` 重新生成），
装完即可挂载，无需额外构建：

```bash
dsh plugin --profile web add github:01men/ybkkasi
```

如需从源码启动独立实例，需要 Node.js ≥ 22.6：

```bash
npm ci
npm start
```

独立实例默认不注入演示数据。首次启动凭据、持久化、备份和企业部署配置见[部署指南](docs/deploy-enterprise.md)。

## 界面

以下截图来自本仓库的演示实例，数据为演示数据：

| 数字员工 | MCP 服务 | 审批与审计 |
| --- | --- | --- |
| [![数字员工列表：健康度、所属组织与最近调用](packages/plugin-console/public/launch/img/23-agents.jpg)](https://demo.ybkkasi.com/) | [![MCP 服务：发布状态、工具清单与健康检查](packages/plugin-console/public/launch/img/24-mcps.jpg)](https://demo.ybkkasi.com/) | [![审批中心：L4 生命周期审批与审计记录](packages/plugin-console/public/launch/img/26-approvals.jpg)](https://demo.ybkkasi.com/) |

## 设计理念

### 堆工具为什么不管用

企业落地 AI 的常见路径是不断采购新工具：一个模型、一个 Agent 框架、一批 MCP 服务。工具越堆越多，组织产出却没有同步变化——问题不在工具不够好，而在**新生产力遇上了旧生产关系**。

生产关系回答三个问题：**人如何占有和使用生产资料**，**人如何分工协作**，**劳动成果如何在组织与个体之间分配**。模型、数据、知识库、智能体是新的生产资料，但当这些资产没有确权、分工仍围绕固定岗位、信息权仍集中在管理层、个体创造的价值既测不到也分不到时，工具换了一茬又一茬，生产力始终释放不出来。

### 元冰可 AIOS 是什么：新生产关系的运行底座

元冰可不打算成为采购清单上的第 N 个 AI 工具。它把企业围绕 AI 重组生产关系所必需的制度基础设施做成了可运行的软件：连接企业的目标、数字员工与 AI 能力，让任务执行、能力调用和交付验收有迹可循。数字员工是协作主体；MCP 服务、Skill、模型渠道、知识库和应用是登记在组织名下的资产。

AI 原生组织需要在五个方面重塑生产关系，平台在每一项下面都有一层底座：

| 重塑点 | 生产关系怎么变 | 元冰可的底座 |
| --- | --- | --- |
| **人与生产资料** | 模型、数据、知识库、智能体需要明确谁拥有、谁使用、谁配置、谁收益；个体不再只是被配发工具的使用者 | 资产以组织登记确权：MCP 服务、Skill、模型渠道、应用、数字员工均有归属组织、权限矩阵与生命周期（发布、审批、下线），使用先过授权 |
| **分工** | 从固定岗位职责，转向按业务结果拆工作流、在人机之间动态派单——谁更快、更便宜、更丝滑，活就派给谁 | 围绕目标、项目、任务组织数字员工协作，任务受控派发、能力受控调用、交付有验收记录，派单过程可追溯 |
| **人与权力** | 信息权不再靠管理层垄断：谁对结果负责、谁能调动智能体，谁就有权 | 权力下沉但不失控：「调动智能体」是可授权的正式权力——工具按调用方权限过滤、on-behalf-of 令牌链、L4 高风险操作强制审批、全程审计 |
| **协作** | 从标准化、稳固的流程，转向分工模糊化、快速迭代 | 平台自身即插件树：各业务域独立启停，协作只经事件总线与扩展点，边界靠接口契约而不是固定岗位 |
| **价值分配** | 个体撬动的价值急剧放大、议价能力上升：回报和溢价给不够，人就会带着能力出去单干 | 每次能力调用幂等计量，透明用量与内部成本参考，未定价显式标注而非记零——先让价值可测、可归账，分配才有依据 |

结论与平台的立场一致：**不解决人与生产资料、人与价值分配的对等问题，这场生产力变革就驱动不起来。** 元冰可不做货币结算，也不替企业做分配决策；它把确权、派单、授权、计量做成每天都在运行的制度，让「用 AI 的人」和「创造的价值」在同一本账上对得上。

## 它是怎么搭起来的

实例本身是一棵 cordis 插件树，与 dsh 使用同一个插件框架。每个业务域是一个独立插件包，自行声明依赖、权限点和事件，可以单独启停；跨插件协作只经由事件总线和扩展点，插件之间不直接读写彼此的数据。仓库包含 25 个插件清单与 9 份领域运维 Skill。

这意味着治理能力不是加在平台外层的补丁，而是每个域自身的一部分：组织、身份、权限、计量、审计各自有归属插件，也各自对调用方负责。

## 接入 dsh

项目提供 dsh `web` profile 的插件包；仓库声明的兼容范围为 `>=0.1.0-rc.7 <0.3.0`，逐版本登记见 `package.json` 的 `dsh.compatibility.dshReleases`（已实测 `0.1.0-rc.7`、`0.2.1-rc.5`）。

> **已修（2026-12-27 实测）：`dsh plugin add` 装完即可挂载，不再需要 workaround。**
> 根因是入口为 `packages/*/src/index.ts`，而 Node 不允许对 **`node_modules` 下的 `.ts`** 做类型剥离
> （此前报 `27 entries did not activate` / `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`）。
> 现仓库随包**预编译**了同级 `.js` 入口（`packages/*/src/*.js`，由 `npm run build` 生成，仅类型擦除、不改语义），
> `cordis.patch.yml` 的 26 条与各包 `exports` 均已指向 `.js`。
> 实测（dsh 0.2.2-rc.5 / Node 22.23.4）：`dsh plugin --profile web add github:01men/ybkkasi` 后启动无未激活条目，
> `/rq`、`/rq/api/health`、`/rq/docs` 均 200。
> 仍建议先用独立实例验证；Docker、demo 与 REST API 不受影响。

挂载配置将控制台和 API 放在 dsh Web 服务的 `/rq` 前缀下。远程 dsh 也可通过一次性接入码连接已有平台，凭证与授权范围由管理员管理。接入和部署细节见[部署指南](docs/deploy-enterprise.md)。

> **让 dsh 会话被平台治理（2026-12-28 起）**：dsh 的模型桥可把平台当 OpenAI 上游——
> `base_url` 指向实例 `/v1`（挂载形态 `/rq/v1`）+ 个人接入令牌（PAT，仅限本人），调用即过
> 平台的鉴权→数据分级→预算熔断→计量链；工具面用 `dshctl mcp dsh-config <服务ID或slug>`
> 生成 `mcp.json` 片段接入 MCP 数据面。两端携带 `x-ybk-session: <dsh 会话 id>` 头，
> 调用量按会话归集进控制台「数字员工 · dsh 会话」台账。配方见
> [部署指南第三节](docs/deploy-enterprise.md)与 [Agent 接入指引 §4.6](docs/agent-onboarding.md)。
> 当前边界（实机验收口径）：模型桥只透传对话字段、不透传 `tools`（宿主经模型桥只做纯对话，模型
> 不会调用工具）；内置角色中仅平台超级管理员持有 `modelgw.invoke`；dsh 侧只能配置静态会话头。

## 面向 Agent 和开发者

| 入口 | 用途 |
| --- | --- |
| [Agent 视图](README.agent.md) | 给自动化调用方的接入事实与安全边界 |
| [llms.txt](llms.txt) | 项目概要、Agent 操作边界与文档索引 |
| [运维 Skill 索引](skills/dsh-ops-admin/SKILL.md) | 按领域查找运维手册；可直接读取或安装到 dsh 的 Skill 目录 |
| `POST /mcp` | 平台运维工具的 MCP 接口；工具列表按调用方权限过滤 |
| `GET /api/openapi.json` | 当前实例的 REST 接口描述，需要授权 |
| [命令行工具](cli/dshctl.mjs) | 平台运维 CLI，支持 `--output json` |
| [资产自助入驻](docs/asset-intake-guide.md) | 无需账号：提交申请 → 审批 → 领机器凭证，Agent / AI 应用 / MCP 服务 / Skill 四类资产均可 |

以上路径以独立实例为例；dsh 挂载形态使用 `/rq` 前缀。访问受保护接口时请使用获得授权的凭据。CLI 的 `--dry-run` 仅对明确支持预演的操作有效；其他写入会被拒绝。

> **没有账号也能试一次真实的登记。** 自助入驻通道 `POST /api/intake/apply` 免登录，
> 三个端点（apply / status / claim）都只认「申请编号 + 一次性领取码」，领取码平台只存哈希。
> 审批通过后资产以草稿形态进台账，拿到的是它自己的机器凭证——不需要找人代登记。
> 接口与流程见[资产自助入驻指引](docs/asset-intake-guide.md)，文档本身可在线看：
> `https://demo.ybkkasi.com/docs/asset-intake-guide.md`。
> ⚠️ 在线演示是只读实例（`DEMO_MODE=1`）：`apply` / `status` / `claim` 三个写端点一律返回
> **405 `DEMO_READONLY`**，这条通道要在自己部署的实例上才能走通（见 `docs/deploy-enterprise.md`）。

接口与工具数量随版本和调用方权限变化，不在本文档中固定——以目标实例的 `/api/openapi.json` 与 `/mcp` 返回为准。

## 运行边界

- **资产口径**：台账资产为 **6 类——MCP / Skill / Agent / 模型网关 / AI 应用 / NAS**（`/api/assets/inventory` 的 `byType` 即此口径）。SaaS 连接器**不在此版本作为独立资产类型**：`plugin-connector` 经 open-connector sidecar 提供的连接器网关可调外部 SaaS 动作，但连接器不进资产台账，早期文案的「7 类」口径作废。
- **数据与可用性**：当前存储形态面向单进程运行，不应让多个进程同时使用同一数据目录；部署前请规划备份和恢复。
- **权限与凭据**：按需授予最小权限，妥善保管令牌、接入码和密钥；审计和审批以实际配置及操作权限为准。
- **模型与工具**：真实调用需要配置相应服务和凭据；演示数据及演示执行结果不代表生产调用。

## 与同类框架的关系

一句话：Dify/n8n 一类解决「怎么搭 AI 应用」，AI Gateway/ThinkWatch 一类解决「调用怎么安全地过」，**ybkkasi 解决「这些 AI 能力归谁、谁能调、用了多少、谁签字、结果怎么验」**——企业 AI 资产与数字员工的控制面。

- 不与应用/工作流平台竞争：资产登记后仍可在 Dify、n8n、Flowise、Langflow 里调用；
- 与模型/MCP 网关重叠最多：差异在资产确权、生命周期与组织归属，以及数字员工任务闭环；
- 与研发交付工作台（如 LoopForge）互补：我们提供组织级资产与审批底座。

分层对照、适用/不适用场景与公开信息来源见 [docs/compare.md](docs/compare.md)（**公开资料评估，未做同环境实测，不做排名**）。

## 文档与社区

[架构说明](docs/ARCHITECTURE.md) · [与同类框架的关系](docs/compare.md) · [企业部署](docs/deploy-enterprise.md) · [更新记录](CHANGELOG.md) · [贡献指南](CONTRIBUTING.md) · [i18n 治理](docs/i18n/README.md) · [English](docs/i18n/en/README.md) · [日本語](docs/i18n/ja/README.md) · [Agent](README.agent.md)

## 技术笔记

做这套东西踩过的坑，写成了长文，不在别处，就在本仓 Discussions 和官网：

| 主题 | 一句话 |
| --- | --- |
| [模型账单月底出来，没人说得清哪个部门花的](https://ybkkasi.com/blog/cost-attribution/) | 归口字段必须在消耗发生那一刻强制写上，并且允许它让调用失败。[Discussion #22](https://github.com/01men/ybkkasi/discussions/22) |
| [Agent 需要的权限是动态的，传统权限模型在这里崩掉](https://ybkkasi.com/blog/agent-permissions/) | 一个 40 毫秒的调用配一个 7 天的 token，中间所有设计都是空的。[Discussion #23](https://github.com/01men/ybkkasi/discussions/23) |
| [AI 网关和 AI 资产治理，有什么不一样？](https://ybkkasi.com/blog/ai-gateway-vs-governance/) | 网关管一次请求，治理管一个资产的整个生命周期。三处断点，网关按设计就不该去补。[Discussion #29](https://github.com/01men/ybkkasi/discussions/29) |
| [1822 项断言全绿：我们怎么测试一个 Agent 管控平台](https://ybkkasi.com/blog/agent-platform-selftest/) | 管控平台测的不是功能对不对，是拦住的时候真的拦住了。[Discussion #30](https://github.com/01men/ybkkasi/discussions/30) |
| [Agent 拿着一把万能 token 横冲直撞：一次真实的越权复盘](https://ybkkasi.com/blog/agent-wildcard-token/) | 令牌权限刚好够、主体身份却丢了。MCP 通道漏传两个归属字段，权限检查全过，没人说得清是谁过的。[Discussion #33](https://github.com/01men/ybkkasi/discussions/33) |
| [两个月 6 万行代码换来 0 star，问题出在第一句话](https://ybkkasi.com/blog/zero-star-first-sentence/) | README 第一屏写的是「我做了什么」，不是「你有什么问题」。六个错误和各自的改法。[Discussion #34](https://github.com/01men/ybkkasi/discussions/34) |
| [30 插件 / 94 权限点 / 499 路由：把六类 AI 资产做成一本台账](https://ybkkasi.com/blog/six-asset-types-plugin-tree/) | 插件树不是网关。路由统计要同时扫两种注册形态，458 是 499 的子集，不能相减。[Discussion #35](https://github.com/01men/ybkkasi/discussions/35) |
| [为什么我们把 6 类 AI 资产统一成一套模型](https://ybkkasi.com/blog/six-asset-model-cost/) | 只投影 11 个可跨类问的字段。代价是 Agent/Skill/NAS 三类成本恒为 0，假 0 会污染所有基于 0 的查询。[Discussion #36](https://github.com/01men/ybkkasi/discussions/36) |
| [98 个 MCP 工具，四个 MCP 目录里一个都搜不到](https://ybkkasi.com/blog/mcp-directory-404/) | `package.json` 里一个 `private: true` 让整条分发链在第一步就死掉，而症状出现在第 3、4 步。附 SPA 站点「200 = 页面存在」验证方法失效的修法。[Discussion #37](https://github.com/01men/ybkkasi/discussions/37) |
| [企业 AI 资产成熟度自测：你的团队在第几级？](https://ybkkasi.com/blog/ai-asset-maturity/) | 五级判据 + 四条可跑自测。卡点几乎总在 L1→L2：清单必然腐烂，台账必须从系统出而不是人填。[Discussion #38](https://github.com/01men/ybkkasi/discussions/38) |

## 联系我们

商业合作、企业部署支持、使用问题或 bug 反馈，任一渠道均可（bug 建议优先提 [GitHub issue](https://github.com/01men/ybkkasi/issues)）：

| 渠道 | 入口 |
| --- | --- |
| 邮箱 | [ybkk01@126.com](mailto:ybkk01@126.com) |
| 企业微信群 | [扫码或点击入群](https://work.weixin.qq.com/ca/cawcdecedba18d0ddb) |
| Telegram 交流群 | [t.me/+YvW7087WEq9kMTg9](https://t.me/+YvW7087WEq9kMTg9) |
| GitHub | [01men/ybkkasi](https://github.com/01men/ybkkasi) · [Issues](https://github.com/01men/ybkkasi/issues) |

| 元冰可公众号（扫码关注） | Telegram 交流群（扫码加入） |
| --- | --- |
| <img src="packages/plugin-console/public/contact-channels/assets/qrcode-official.jpg" width="200" alt="元冰可公众号二维码"> | <img src="packages/plugin-console/public/contact-channels/assets/qrcode-telegram.png" width="200" alt="Telegram 交流群二维码"> |

> 演示站 [demo.ybkkasi.com](https://demo.ybkkasi.com/) 的介绍页（/launch）底部同样挂有以上联系方式（`<contact-channels>` 组件，见 `packages/plugin-console/public/contact-channels/README.md`），可在任意页面复用。

本项目采用 [MIT License](LICENSE)。
