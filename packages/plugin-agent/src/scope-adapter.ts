/**
 * Agent 域接入资产归属与授权底座（C1）。
 */
import type { Context } from '@deepseek-ai/cordis'
import { entitySnapshot, type AssetSnapshot, type ScopeAdapter } from '../../plugin-resource-core/src/asset-scope.ts'
import { t } from '../../platform-i18n/src/index.ts'

export const name = 'agent-scope-adapter'
export const inject = ['assetScope', 'resourceCore', 'agentRegistry']

export function apply(ctx: Context) {
  const collection = () => ctx.resourceCore.collection('agent')
  const snapshotOf = (entity: Parameters<typeof entitySnapshot>[0]): AssetSnapshot =>
    entitySnapshot(entity, 'agent', String(entity.attrs?.['description'] ?? '').slice(0, 80) || undefined)
  ctx.assetScope.registerAdapter({
    type: 'agent',
    // 管理员取上线审批 ∪ 下线，不取 agent.write（每个 Agent 凭证的默认权限点——
    // 取它等于任一 Agent 凭证都能维护全平台 Agent）
    adminPoints: ['agent.approve', 'agent.offline'],
    describe: (id) => {
      const agent = collection().get(id)
      return agent ? snapshotOf(agent) : undefined
    },
    list: () => ctx.resourceCore.list('agent').map(snapshotOf),
    setOrg: (id, orgId) => snapshotOf(collection().update(id, { orgId })),
    setOwner: (id, ownerId) => snapshotOf(collection().update(id, { ownerId })),
    offline: (id, actor, reason) => {
      const approval = ctx.agentRegistry.requestOffline(id, { id: actor.userId ?? actor.principalId, name: actor.name }, reason)
      return t('已发起下线审批（L4，审批单 {id}），通过后执行下线并吊销机器凭证', { id: approval.id })
    },
  } satisfies ScopeAdapter)
}
