/**
 * MCP 服务域接入资产归属与授权底座（C1）。
 *
 * 负责人：McpServiceRecord.ownerId（C1 起登记时写入登记人；此前只有 owner 显示名，无法作归属锚点）。
 * 存量服务没有 ownerId = 没有负责人，底座不按部门放开——需管理员经 asset_update(ownerId) 指定。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { AssetSnapshot, ScopeAdapter } from '../../plugin-resource-core/src/asset-scope.ts'
import type { McpServiceRecord } from './index.ts'
import { t } from '../../platform-i18n/src/index.ts'

export const name = 'mcp-scope-adapter'
export const inject = ['assetScope', 'mcpRegistry', 'resourceCore']

function snapshot(service: McpServiceRecord): AssetSnapshot {
  return {
    id: service.id,
    type: 'mcp',
    name: service.name,
    ...(service.ownerId ? { ownerId: service.ownerId } : {}),
    orgId: service.orgId,
    status: service.status,
    // MCP 服务没有「全员可见」语义：调用授权仍由权限组决定，归属通道只是叠加的可达关系
    public: false,
    summary: String(service.description ?? '').slice(0, 80) || undefined,
  }
}

export function apply(ctx: Context) {
  ctx.assetScope.registerAdapter({
    type: 'mcp',
    // 管理员取服务管理 ∪ 下线
    adminPoints: ['mcp.service.write', 'mcp.service.offline'],
    describe(id) {
      const service = ctx.mcpRegistry.services().get(id)
      return service ? snapshot(service) : undefined
    },
    list() {
      return ctx.mcpRegistry.services().all().map(snapshot)
    },
    setOrg(id, orgId) {
      return snapshot(ctx.mcpRegistry.services().update(id, { orgId }))
    },
    setOwner(id, ownerId) {
      return snapshot(ctx.mcpRegistry.services().update(id, { ownerId }))
    },
    offline(id, actor, reason) {
      const impact = ctx.resourceCore.impact('mcp_service', id)
      const approval = ctx.mcpRegistry.requestOfflineApproval(id, { id: actor.userId ?? actor.principalId, name: actor.name }, reason,
        impact.map((item) => `${item.type}:${item.name}`))
      return t('已发起下线审批（L4，审批单 {id}），通过后执行下线并吊销相关令牌', { id: approval.id })
    },
  } satisfies ScopeAdapter)
}
