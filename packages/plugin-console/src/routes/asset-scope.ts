/**
 * 资产归属与授权底座的 REST 接入面（C1，2026-12-01）。
 *
 * 成员视角的资产自助面：盘点本人可用资产（按来源归因）、查看某资产对自己的可用性、把本人负责的
 * 资产单独授权给部门 / 成员、变更归属、由管理员指定负责人、下线。
 * 全部路由守 asset.self——它只表示「可以进入自助面」；写操作在底座按「负责人或该类型管理员」裁定，
 * 被拒返回 403 并回显裁决编号（decisionId）与原因。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { HttpExchange } from '../../../platform-core/src/index.ts'
import type { AssetScopeService, AssetType } from '../../../plugin-resource-core/src/asset-scope.ts'
import { AssetScopeDeniedError } from '../../../plugin-resource-core/src/asset-scope.ts'
import { t } from '../../../platform-i18n/src/index.ts'
import type { ConsoleRouteDeps } from './deps.ts'

const TYPE_LABELS: Record<AssetType, string> = { skill: 'Skill', mcp: 'MCP 服务', nas: 'NAS 存储', agent: 'Agent', app: 'AI 应用' }
const TYPES = Object.keys(TYPE_LABELS) as AssetType[]

/** 底座为可选依赖（软读）：缺席时路由回 503，而不是让整个 console 不装配。 */
function scopeOf(ctx: Context): AssetScopeService | undefined {
  try {
    return (ctx as { reflect?: { get(name: string, strict?: boolean): unknown } }).reflect?.get('assetScope', false) as AssetScopeService | undefined
  } catch {
    return undefined
  }
}

/** 底座拒绝（不是负责人 / 不是管理员）→ 403；其余业务错误交给 guarded 转 400。 */
function failScopeError(exchange: HttpExchange, error: unknown): boolean {
  if (error instanceof AssetScopeDeniedError) {
    exchange.fail(403, 'ASSET_SCOPE_DENIED', error.message)
    return true
  }
  return false
}

/** 解析资产类型：未接入底座的类型按不存在处理。 */
function requireType(scope: AssetScopeService, type: string): AssetType {
  if (!TYPES.includes(type as AssetType) || !scope.adapterOf(type)) {
    throw new Error(t('{type} 类资产暂未接入资产归属底座', { type: TYPE_LABELS[type as AssetType] ?? type }))
  }
  return type as AssetType
}

export function registerAssetScopeRoutes(ctx: Context, deps: ConsoleRouteDeps): void {
  const { guarded, body, changeLog, caller } = deps

  const unavailable = (exchange: HttpExchange) => {
    exchange.fail(503, 'ASSET_SCOPE_UNAVAILABLE', t('资产归属与授权底座未装配'))
  }

  // -- 成员视角 -------------------------------------------------------------
  guarded('GET', '/api/assets/mine', 'asset.self', (exchange) => {
    const scope = scopeOf(ctx)
    if (!scope) return unavailable(exchange)
    const type = exchange.query.get('type') ?? undefined
    const mine = scope.mine(caller(exchange), {
      ...(type ? { type: requireType(scope, type) } : {}),
      ...(exchange.query.get('details') === 'true' ? { details: true } : {}),
    })
    const brief = (asset: { type: AssetType; id: string; name: string; status: string; orgId?: string; summary?: string }) => ({
      type: asset.type, id: asset.id, name: asset.name, status: asset.status,
      ...(asset.orgId ? { orgId: asset.orgId } : {}), ...(asset.summary ? { summary: asset.summary } : {}),
    })
    return {
      owner: mine.owner.map(brief), org: mine.org.map(brief), grant: mine.grant.map(brief),
      public: { count: mine.public.count, items: mine.public.items.map(brief) },
      admin: { count: mine.admin.count, items: mine.admin.items.map(brief) },
    }
  })

  guarded('GET', '/api/assets/scope/options', 'asset.self', (exchange) => {
    const scope = scopeOf(ctx)
    if (!scope) return unavailable(exchange)
    const assetType = exchange.query.get('assetType') ?? undefined
    return scope.scopeOptions(caller(exchange), {
      ...(assetType ? { assetType } : {}),
      ...(exchange.query.get('assetId') ? { assetId: exchange.query.get('assetId')! } : {}),
      ...(exchange.query.get('q') ? { q: exchange.query.get('q')! } : {}),
    })
  })

  guarded('GET', '/api/assets/:type/:id/access', 'asset.self', (exchange) => {
    const scope = scopeOf(ctx)
    if (!scope) return unavailable(exchange)
    const type = requireType(scope, String(exchange.params['type'] ?? ''))
    const id = exchange.params['id']!
    const verdict = scope.access(type, id, caller(exchange))
    if (!verdict.allowed) {
      scope.recordDenied(type, id, caller(exchange), verdict, exchange.path)
      exchange.fail(403, 'ASSET_ACCESS_DENIED', t('当前调用者对该资产不可用（按不存在处理）'), { decisionId: verdict.decisionId, decisionReasons: verdict.decisionReasons })
      return
    }
    return verdict
  })

  // -- 消费方视图（C5，2026-12-01） ---------------------------------------------
  // 负责人 / 管理员视角：谁在用这项资产（按主体归集窗口内的用量）。agent 类型反向给出它消费了什么；
  // skill 附已安装的 Agent；mcp 附授权主体（权限组 + 归属通道）。消费方身份属负责人可见面，非负责人 403。
  guarded('GET', '/api/assets/:type/:id/consumers', 'asset.self', (exchange) => {
    const scope = scopeOf(ctx)
    if (!scope) return unavailable(exchange)
    const type = requireType(scope, String(exchange.params['type'] ?? ''))
    const id = exchange.params['id']!
    if (!scope.isManager(type, id, caller(exchange))) {
      exchange.fail(403, 'ASSET_SCOPE_DENIED', t('仅资产负责人或管理员可查看消费方'))
      return
    }
    const asset = scope.describe(type, id)!
    const days = Math.min(Math.max(Number(exchange.query.get('days') ?? 30) || 30, 1), 366)
    const from = new Date(Date.now() - days * 86_400_000).toISOString()
    const nameOf = (key: string): string => {
      const [kind, keyId] = key.split(':', 2).map((part) => part ?? '')
      if (kind === 'user') return ctx.iam.users().get(keyId)?.displayName ?? key
      if (kind === 'agent' || kind === 'app') return ctx.resourceCore.get(kind, keyId)?.name ?? key
      if (kind === 'skill') return ctx.skillHub.skills().get(keyId)?.name ?? key
      if (kind === 'mcp') return ctx.mcpRegistry.services().findOne((service) => service.slug === keyId || service.id === keyId)?.name ?? key
      return key
    }
    const aggregate = (items: Array<{ subject: string; resource: string; occurred_at: string; meters: Array<{ key: string; value: number }>; pricing: { cost_cents: number } }>, keyOf: (item: typeof items[number]) => string) => {
      const buckets = new Map<string, { key: string; calls: number; tokens: number; costCents: number; lastAt: string }>()
      for (const item of items) {
        const key = keyOf(item)
        const bucket = buckets.get(key) ?? { key, calls: 0, tokens: 0, costCents: 0, lastAt: '' }
        bucket.calls += 1
        bucket.tokens += item.meters.filter((meter) => /token/i.test(meter.key)).reduce((sum, meter) => sum + (Number(meter.value) || 0), 0)
        bucket.costCents += Number(item.pricing.cost_cents) || 0
        if (item.occurred_at > bucket.lastAt) bucket.lastAt = item.occurred_at
        buckets.set(key, bucket)
      }
      return [...buckets.values()].sort((a, b) => b.calls - a.calls).slice(0, 100)
        .map((bucket) => ({ ...bucket, kind: bucket.key.split(':')[0] ?? '', name: nameOf(bucket.key) }))
    }
    // usage 资源键：mcp 以 slug 记账（mcp:<slug>），其余为 <type>:<id>
    const resourceKey = type === 'mcp' ? `mcp:${ctx.mcpRegistry.services().get(id)?.slug ?? id}` : `${type}:${id}`
    const consumers = aggregate(ctx.usage.query({ resource: resourceKey, from, limit: 1000 }).items, (item) => item.subject)
    const result: Record<string, unknown> = { type, id, name: asset.name, days, from, consumers, total: consumers.reduce((sum, item) => sum + item.calls, 0) }
    if (type === 'agent') {
      result.consumed = aggregate(ctx.usage.query({ subject: `agent:${id}`, from, limit: 1000 }).items, (item) => item.resource)
    }
    if (type === 'skill') {
      result.installedAgents = ctx.resourceCore.impact('skill', id)
        .filter((item) => item.type === 'agent')
        .map((item) => ({ id: item.id, name: item.name, status: item.status }))
    }
    if (type === 'mcp') {
      const groups = ctx.mcpRegistry.permGroups().all().filter((group) => Boolean(group.policies[id]))
      result.authorizedSubjects = groups.flatMap((group) => group.subjects.map((subject) => ({
        type: subject.type, id: subject.id, name: subject.name, via: 'perm-group', groupName: group.name,
        readOnly: Boolean(group.policies[id]?.constraints.readOnly),
      })))
      result.access = {
        owner: asset.ownerId ? { id: asset.ownerId, name: nameOf(`user:${asset.ownerId}`) } : null,
        org: asset.orgId ? { id: asset.orgId, name: ctx.iam.orgs().get(asset.orgId)?.name ?? asset.orgId } : null,
        grants: scope.grantsFor('mcp', id).map((grant) => ({ subjectType: grant.subjectType, subjectId: grant.subjectId, subjectName: grant.subjectName ?? grant.subjectId })),
      }
    }
    return result
  })

  // -- 单独授权 -------------------------------------------------------------
  guarded('GET', '/api/assets/:type/:id/grants', 'asset.self', (exchange) => {
    const scope = scopeOf(ctx)
    if (!scope) return unavailable(exchange)
    const type = requireType(scope, String(exchange.params['type'] ?? ''))
    const id = exchange.params['id']!
    if (!scope.isManager(type, id, caller(exchange))) {
      exchange.fail(403, 'ASSET_SCOPE_DENIED', t('仅资产负责人或管理员可查看授权明细'))
      return
    }
    return { grants: scope.grantsFor(type, id) }
  })

  guarded('POST', '/api/assets/:type/:id/grants', 'asset.self', (exchange) => {
    const scope = scopeOf(ctx)
    if (!scope) return unavailable(exchange)
    const type = requireType(scope, String(exchange.params['type'] ?? ''))
    const id = exchange.params['id']!
    const input = body<{ subjectType: 'user' | 'org'; subjectId: string; reason?: string }>(exchange)
    if ((input.subjectType !== 'user' && input.subjectType !== 'org') || !String(input.subjectId ?? '').trim()) {
      exchange.fail(400, 'BAD_REQUEST', t('subjectType 须为 user（成员）或 org（部门），subjectId 必填'))
      return
    }
    try {
      const result = scope.grant(type, id, { type: input.subjectType, id: String(input.subjectId).trim() }, caller(exchange), input.reason)
      if (!result.deduped) changeLog(exchange, 'asset.grant.create', type, id, scope.describe(type, id)?.name ?? id, `${input.subjectType}:${input.subjectId}${input.reason ? ` · ${input.reason}` : ''}`)
      return { grant: result.grant, deduped: result.deduped }
    } catch (error) {
      if (failScopeError(exchange, error)) return
      throw error
    }
  })

  guarded('DELETE', '/api/assets/:type/:id/grants/:grantId', 'asset.self', (exchange) => {
    const scope = scopeOf(ctx)
    if (!scope) return unavailable(exchange)
    const type = requireType(scope, String(exchange.params['type'] ?? ''))
    const id = exchange.params['id']!
    try {
      const record = scope.revoke(exchange.params['grantId']!, caller(exchange))
      changeLog(exchange, 'asset.grant.revoke', type, id, scope.describe(type, id)?.name ?? id, `${record.subjectType}:${record.subjectId}`)
      return { revoked: true, grantId: record.id }
    } catch (error) {
      if (failScopeError(exchange, error)) return
      throw error
    }
  })

  // -- 归属与负责人 ---------------------------------------------------------
  guarded('GET', '/api/assets/:type/:id/org', 'asset.self', (exchange) => {
    const scope = scopeOf(ctx)
    if (!scope) return unavailable(exchange)
    const type = requireType(scope, String(exchange.params['type'] ?? ''))
    const asset = scope.describe(type, exchange.params['id']!)
    if (!asset) throw new Error(t('资产不存在：{type}:{id}', { type: TYPE_LABELS[type], id: exchange.params['id'] }))
    const verdict = scope.access(type, asset.id, caller(exchange))
    if (!verdict.allowed) {
      scope.recordDenied(type, asset.id, caller(exchange), verdict, exchange.path)
      exchange.fail(403, 'ASSET_ACCESS_DENIED', t('当前调用者对该资产不可用（按不存在处理）'), { decisionId: verdict.decisionId, decisionReasons: verdict.decisionReasons })
      return
    }
    return { type, id: asset.id, orgId: asset.orgId ?? '', ownerId: scope.isManager(type, asset.id, caller(exchange)) ? asset.ownerId ?? '' : undefined }
  })

  guarded('PUT', '/api/assets/:type/:id/org', 'asset.self', (exchange) => {
    const scope = scopeOf(ctx)
    if (!scope) return unavailable(exchange)
    const type = requireType(scope, String(exchange.params['type'] ?? ''))
    const id = exchange.params['id']!
    const input = body<{ orgId: string }>(exchange)
    if (!String(input.orgId ?? '').trim()) {
      exchange.fail(400, 'BAD_REQUEST', t('orgId 必填'))
      return
    }
    try {
      const before = scope.describe(type, id)?.orgId ?? ''
      const updated = scope.setOrg(type, id, String(input.orgId).trim(), caller(exchange))
      changeLog(exchange, 'asset.org.update', type, id, updated.name, `${before || '（未指定）'} → ${updated.orgId}`)
      return { type, id: updated.id, name: updated.name, orgId: updated.orgId }
    } catch (error) {
      if (failScopeError(exchange, error)) return
      throw error
    }
  })

  guarded('PUT', '/api/assets/:type/:id/owner', 'asset.self', (exchange) => {
    const scope = scopeOf(ctx)
    if (!scope) return unavailable(exchange)
    const type = requireType(scope, String(exchange.params['type'] ?? ''))
    const id = exchange.params['id']!
    const input = body<{ ownerId: string }>(exchange)
    if (!String(input.ownerId ?? '').trim()) {
      exchange.fail(400, 'BAD_REQUEST', t('ownerId 必填'))
      return
    }
    try {
      const updated = scope.assignOwner(type, id, String(input.ownerId).trim(), caller(exchange))
      changeLog(exchange, 'asset.owner.assign', type, id, updated.name, `负责人 → ${updated.ownerId ?? ''}`)
      return { type, id: updated.id, name: updated.name, ownerId: updated.ownerId }
    } catch (error) {
      if (failScopeError(exchange, error)) return
      throw error
    }
  })

  guarded('POST', '/api/assets/:type/:id/offline', 'asset.self', (exchange) => {
    const scope = scopeOf(ctx)
    if (!scope) return unavailable(exchange)
    const type = requireType(scope, String(exchange.params['type'] ?? ''))
    const id = exchange.params['id']!
    const input = body<{ reason: string }>(exchange)
    if (!String(input.reason ?? '').trim()) {
      exchange.fail(400, 'BAD_REQUEST', t('下线必须填写原因（护栏要求）'))
      return
    }
    try {
      const result = scope.offline(type, id, caller(exchange), String(input.reason).trim())
      changeLog(exchange, 'asset.offline', type, id, scope.describe(type, id)?.name ?? id, `${result.note}；原因：${input.reason}`)
      return result
    } catch (error) {
      if (failScopeError(exchange, error)) return
      throw error
    }
  })
}
