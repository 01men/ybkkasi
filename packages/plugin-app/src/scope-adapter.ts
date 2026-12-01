/**
 * AI 应用域接入资产归属与授权底座（C1）。
 */
import type { Context } from '@deepseek-ai/cordis'
import { entitySnapshot, type AssetSnapshot, type ScopeAdapter } from '../../plugin-resource-core/src/asset-scope.ts'
import { t } from '../../platform-i18n/src/index.ts'

export const name = 'app-scope-adapter'
export const inject = ['assetScope', 'resourceCore', 'appRegistry']

export function apply(ctx: Context) {
  const collection = () => ctx.resourceCore.collection('app')
  const snapshotOf = (entity: Parameters<typeof entitySnapshot>[0]): AssetSnapshot =>
    entitySnapshot(entity, 'app', String(entity.attrs?.['description'] ?? '').slice(0, 80) || undefined)
  ctx.assetScope.registerAdapter({
    type: 'app',
    // 管理员取 app.offline（下架是 L4 动作，不随应用凭证默认下发）；不取 app.write
    adminPoints: ['app.offline'],
    describe: (id) => {
      const app = collection().get(id)
      return app ? snapshotOf(app) : undefined
    },
    list: () => ctx.resourceCore.list('app').map(snapshotOf),
    setOrg: (id, orgId) => snapshotOf(collection().update(id, { orgId })),
    setOwner: (id, ownerId) => snapshotOf(collection().update(id, { ownerId })),
    offline: (id, actor, reason) => {
      const approval = ctx.appRegistry.requestOffline(id, { id: actor.userId ?? actor.principalId, name: actor.name }, reason)
      return t('已发起下架审批（L4，审批单 {id}），通过后执行下架', { id: approval.id })
    },
  } satisfies ScopeAdapter)
}
