# 资产自助入驻指引（公开通道）

> 源码仓库：https://github.com/01men/ybkkasi ｜ 在线演示（只读）：https://demo.ybkkasi.com/launch ｜ 产品站：https://ybkkasi.com
> 本文档随服务发布，可直接访问：`/docs/asset-intake-guide.md`。适用于**还没有平台账号**的资产提供方——
> 外部开发者、合作伙伴、尚未开通账号的同事。已有账号的成员请直接登录控制台，在「平台接入 → 自助入驻」提交
> （负责人自动为本人，无需领取码）。
>
> 下文示例里的 `<平台地址>` 指你自己部署的实例；按 `docs/deploy-enterprise.md` 起服务后默认是
> `http://127.0.0.1:7300`（示例因此一律用 `http://`；若你在前面挂了启用 TLS 的反向代理，自行改成 `https://`）。
> **在线演示 `demo.ybkkasi.com` 是只读实例，这三个写端点会返回 405
> `DEMO_READONLY`**，只能用来读接口说明，不能真的提交。

平台上的四类资产都支持自助入驻：**Agent（数字员工）**、**AI 应用**、**MCP 服务**、**Skill**。
流程只有三步：**提交申请 → 等待审批 → 领取凭证**。审批通过的那一刻，资产已经以草稿形态登记进平台，
你拿到的是它自己的机器凭证——之后的资料更新、指标提报都由你（或你指定的负责人）自己完成，不需要找人代登记。

```
POST /api/intake/apply     提交申请（匿名）        → 返回 applyId + 一次性领取码（只显示一次）
POST /api/intake/status    查询进度               ← applyId + 领取码
POST /api/intake/claim     审批通过后一次性领取凭证 ← applyId + 领取码
```

三个端点都免登录。后两个靠「申请编号 + 领取码」鉴权：领取码只在平台存哈希，不符一律 401，响应里**永远不会**出现凭证。

## 1. 提交申请

```bash
curl -X POST http://<平台地址>/api/intake/apply \
  -H 'content-type: application/json' \
  -d '{
    "kind": "agent",
    "name": "合同审查助手",
    "summary": "面向法务的合同条款审查与风险提示",
    "description": "读取合同文本，标注风险条款并给出修改建议。",
    "contact": "someone@example.com",
    "model": "deepseek-chat",
    "riskLevel": "medium"
  }'
```

响应：

```json
{
  "applyId": "itk_xxx",
  "kind": "agent",
  "status": "pending",
  "expiresAt": "2026-12-15T00:00:00.000Z",
  "claimCode": "ic_xxxxxxxx",
  "note": "领取码只显示这一次：请与申请编号一起保存…"
}
```

**请立即保存 `applyId` 与 `claimCode`**：领取码只出现这一次，丢了就无法查询进度或领取凭证（只能重新申请）。

### 公共字段

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `kind` | 是 | `agent` / `app` / `mcp` / `skill` |
| `name` | 是 | 平台内唯一，≤60 字。与已有资产或在途申请同名会返回 409 |
| `summary` | 否 | 一句话简介，≤200 字（进审批单） |
| `description` | 否 | 详细说明，≤2000 字 |
| `contact` | 否 | 联系方式，≤100 字。**只是给审批人看的文本，不是账号**，不会被当作负责人 |

### 各类型专属字段

| 类型 | 字段 | 说明 |
| --- | --- | --- |
| `agent` | `model` | 模型目录里的 slug，缺省 `deepseek-chat`；不在目录内返回 400 |
| | `riskLevel` | `low` / `medium` / `high`，缺省 `medium` |
| | `autonomy` | 可选，`A0`–`A3` |
| | `entryUrl` | 可选，只收 http(s) |
| `app` | `appType` | `web` / `h5` / `miniapp` / `desktop` / `api`，缺省 `web` |
| | `entryUrl` | 可选，只收 http(s) |
| `mcp` | `endpoint` | **必填**，只收 http(s) |
| | `transport` | `http`（缺省）/ `sse` |
| | `tools` | 可选，≤50 个 `{ name, description? }`；工具名只允许字母、数字、`_ . -`。风险等级一律登记为 `unknown`——写能力须经平台的风险登记审批后才会放行 |
| `skill` | `content` | **必填**，SKILL.md 全文，≤20000 字（保留多行） |
| | `category` / `tags` | 可选，类目须为平台标准类目；标签 ≤10 个 |

入参按白名单处理：控制字符会被清理，超长字段被截断；`javascript:` / `data:` / `file:` 等地址一律拒绝。

## 2. 查询进度

```bash
curl -X POST http://<平台地址>/api/intake/status \
  -H 'content-type: application/json' \
  -d '{ "applyId": "itk_xxx", "claimCode": "ic_xxxxxxxx" }'
```

`status` 取值：`pending`（待审）→ `approved`（已通过，待领取）→ `claimed`（已领取）；或 `rejected`（已驳回，带 `reason`）；`expired`（申请 14 天未审批，或通过后 72 小时未领取）；`failed`（审批通过但登记失败，带 `reason`，同名占位已释放，可重新提交）。

## 3. 领取凭证

审批通过后（`status = approved`）：

```bash
curl -X POST http://<平台地址>/api/intake/claim \
  -H 'content-type: application/json' \
  -d '{ "applyId": "itk_xxx", "claimCode": "ic_xxxxxxxx" }'
```

- **agent / app**：返回 `{ resourceId, slug, credential: { clientId, clientSecret } }`。`clientSecret` 只显示这一次——审批执行期生成的初始密钥已被丢弃，这里是专门为你轮换出的一次性明文。请立即安全保存，之后可在控制台由负责人轮换。
- **mcp / skill**：这类资产没有机器凭证，返回 `credential: null`。MCP 服务已登记为草稿；Skill 已进入扫描与上架审批流程，后续由负责人在控制台推进。

| 情况 | 返回 |
| --- | --- |
| 尚未通过审批 | 409 `INTAKE_NOT_APPROVED` |
| 已领取过（一次性） | 409 `INTAKE_ALREADY_CLAIMED` |
| 超过 72 小时领取有效期 | 410 `INTAKE_CLAIM_EXPIRED`（请联系负责人在控制台轮换机器凭证） |

拿到凭证后，按对应类型的接入规范继续：Agent 见 [`/docs/agent-onboarding.md`](./agent-onboarding.md)，应用见 [`/docs/app-onboarding.md`](./app-onboarding.md)。

## 4. 负责人是谁

公开申请里填的 `contact` 只是联系方式。**负责人由审批人在审批前确认**为平台上的在册账号；没有确认时，审批通过即由审批人代管，之后可在控制台「资产归属」里改派。负责人决定资产归属哪个部门、谁可以看到和使用它。

## 5. 限制

| 项 | 缺省 | 环境变量 |
| --- | --- | --- |
| 全平台待审申请上限 | 200 | `INTAKE_PENDING_MAX` |
| 同一来源在途申请上限 | 5 | `INTAKE_PER_SOURCE_PENDING_MAX` |
| 同一来源每小时提交上限 | 10 | `INTAKE_PER_SOURCE_PER_HOUR` |
| 申请有效期（未审批即过期） | 14 天 | `INTAKE_APPLICATION_TTL_DAYS` |
| 凭证领取有效期 | 72 小时 | `INTAKE_CLAIM_TTL_HOURS` |

「同一来源」按请求方地址判定。平台部署在反向代理之后时，缺省取代理地址；只有把代理地址登记进 `TRUSTED_PROXY_CIDRS`（逗号分隔 IP / CIDR）后，才会从 `X-Forwarded-For` 取最右侧的非可信一跳——白名单缺省为空，不信任任何转发头。

演示模式（`DEMO_MODE=1`）下写接口一律 405，公开通道同样关闭。
