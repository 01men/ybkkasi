/**
 * Skill 域接入资产归属与授权底座（C1）：以适配器把 Skill 记录投影为资产快照，并提供域内写操作。
 * 底座不感知 Skill 记录结构，本文件不复制任何判定逻辑。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { AssetSnapshot, ScopeAdapter } from '../../plugin-resource-core/src/asset-scope.ts'
import type { SkillRecord } from './index.ts'
import { t } from '../../platform-i18n/src/index.ts'

export const name = 'skillhub-scope-adapter'
export const inject = ['assetScope', 'skillHub']

function snapshot(skill: SkillRecord): AssetSnapshot {
  const published = skill.status === 'published' || skill.status === 'deprecated'
  return {
    id: skill.id,
    type: 'skill',
    name: skill.name,
    ownerId: skill.authorId,
    orgId: skill.orgId,
    status: skill.status,
    // 全员可见 = 已上架且 visibility=all（与 skillHub.visibleTo 同口径）
    public: published && (skill.visibility ?? 'all') === 'all',
    summary: skill.summary,
  }
}

export function apply(ctx: Context) {
  ctx.assetScope.registerAdapter({
    type: 'skill',
    // 管理员取 skill.publish（上架 / 下架），不取 skill.submit（开发者默认持有）
    adminPoints: ['skill.publish'],
    describe(id) {
      const skill = ctx.skillHub.skills().get(id)
      return skill ? snapshot(skill) : undefined
    },
    list() {
      return ctx.skillHub.skills().all().map(snapshot)
    },
    setOrg(id, orgId) {
      return snapshot(ctx.skillHub.skills().update(id, { orgId }))
    },
    setOwner(id, ownerId) {
      const skill = ctx.skillHub.skills().get(id)
      if (!skill) throw new Error(t('Skill 不存在：{id}', { id }))
      const user = ctx.reflect.get('iam', false) as { users(): { get(userId: string): { displayName?: string } | undefined } } | undefined
      const ownerName = user?.users().get(ownerId)?.displayName ?? skill.authorName
      return snapshot(ctx.skillHub.skills().update(id, { authorId: ownerId, authorName: ownerName }))
    },
    offline(id, actor, reason) {
      const result = ctx.skillHub.deprecate(id, actor.name, reason, false)
      return result.referencingAgents.length > 0
        ? t('已弃用；{count} 个 Agent 仍在引用，已触发存量引用告警', { count: String(result.referencingAgents.length) })
        : t('已弃用')
    },
  } satisfies ScopeAdapter)
}
