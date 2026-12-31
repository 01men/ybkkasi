/**
 * 资产自助入驻（C4，2026-12-01）。
 *
 * 此前资产进场只有两条路：管理员在控制台手工登记，或持 agent.write / app.write 等权限点的账号走 REST。
 * 团队外的人（外部开发者、还没有账号的同事）想把自己的 Agent / 应用 / MCP 服务 / Skill 放进平台，
 * 只能找人代登记——负责人、归属组织、接入凭证都在别人手里，后续维护也要靠别人。
 *
 * 现在提供「先申请、后审批、审批通过即登记、凭证一次性领取」的自助通道：
 *   - 公开通道（免登录）：POST /api/intake/apply → 凭 applyId + 一次性领取码查进度（/status）、
 *     审批通过后一次性领取机器凭证（/claim）。领取码只存哈希，响应只出现一次。
 *   - 登录态通道：POST /api/intake/mine（负责人自动为本人）→ GET /api/intake/mine → POST /api/intake/mine/:id/claim。
 *   - 两条通道共用一条审批链路：审批单 kind=asset.intake，通过即由执行器登记草稿资源
 *     （agent / app 同建机器凭证，执行期即丢弃初始 secret；领取时轮换出一次性明文）。
 *
 * 护栏：
 *   - 公开入参严格白名单：控制字符清理 + 长度上限，SKILL.md 保留多行；URL 只收 http(s)；
 *     MCP 工具风险缺省 unknown（写能力仍须风险登记审批）；模型须在目录内。
 *   - 公开单不直接采信自填账号：负责人由审批人在审批前确认（PUT /api/intake/applications/:id/owner），
 *     未确认时通过即由审批人代管（之后可经资产归属底座改派）。
 *   - 限流与去重：全局待审上限、同一来源在途上限与每小时提交上限；同名资产 / 同名在途申请 409。
 *   - 过期：申请单 14 天未审批即过期（不可再批准）；凭证领取有效期 72 小时，过期 410、重放 409。
 *   - 来源地址：缺省取 socket 地址；仅当 socket 地址命中 TRUSTED_PROXY_CIDRS（逗号分隔 IP / CIDR）
 *     时才从 x-forwarded-for 取最右侧非可信代理一跳——白名单缺省为空，不信任任何转发头。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { HttpExchange } from '../../../platform-core/src/index.ts'
import { generateSecret, newId, sha256Hex, type Collection, type RecordBase } from '../../../platform-core/src/index.ts'
import { t } from '../../../platform-i18n/src/index.ts'
import { isDemoMode } from '../demo-mode.ts'
import type { ConsoleRouteDeps } from './deps.ts'

export type IntakeKind = 'agent' | 'app' | 'mcp' | 'skill'
export const INTAKE_KINDS: readonly IntakeKind[] = ['agent', 'app', 'mcp', 'skill']

export interface IntakeApplication extends RecordBase {
  kind: IntakeKind
  name: string
  summary: string
  /** 白名单化后的类型专属字段（已清理控制字符、截断到上限）。 */
  detail: Record<string, unknown>
  /** public=公开通道（凭领取码）；member=登录态通道（负责人为本人）。 */
  channel: 'public' | 'member'
  applicantUserId?: string
  /** 申请人显示：公开单为自填联系方式（非可信账号），登录态为账号显示名。 */
  applicantName: string
  contact?: string
  /** 来源地址（限流与审计依据；可信代理白名单内才解析转发头）。 */
  sourceIp: string
  /** 一次性领取码的 sha256；登录态单不使用（空串）。 */
  claimCodeHash: string
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'claimed' | 'failed'
  approvalId?: string
  /** 审批人确认的负责人（人类账号 id）。 */
  ownerId?: string
  ownerName?: string
  orgId?: string
  resourceId?: string
  resourceSlug?: string
  /** agent / app 的机器主体（领取时轮换其 secret）。 */
  principalId?: string
  expiresAt: string
  claimExpiresAt?: string
  claimedAt?: string
  decidedAt?: string
  decidedBy?: string
  reason?: string
}

interface RateWindow extends RecordBase { key: string; windowStart: number; count: number }

const KIND_LABEL: Record<IntakeKind, string> = { agent: 'Agent', app: 'AI 应用', mcp: 'MCP 服务', skill: 'Skill' }
const APP_TYPES = ['web', 'h5', 'miniapp', 'desktop', 'api'] as const
const AUTONOMY = ['A0', 'A1', 'A2', 'A3'] as const
const RISK_LEVELS = ['low', 'medium', 'high'] as const

/** 环境变量数值：未设置 / 空串 / 非法值一律回落缺省（空串不能当成 0——那会把上限关成「全部拒绝」）。 */
const num = (name: string, fallback: number) => {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : fallback
}
const limits = () => ({
  pendingMax: num('INTAKE_PENDING_MAX', 200),
  perSourcePendingMax: num('INTAKE_PER_SOURCE_PENDING_MAX', 5),
  perSourcePerHour: num('INTAKE_PER_SOURCE_PER_HOUR', 10),
  claimTtlHours: num('INTAKE_CLAIM_TTL_HOURS', 72),
  applicationTtlDays: num('INTAKE_APPLICATION_TTL_DAYS', 14),
  mcpToolsMax: 50,
})

/** 文本清理：去掉 C0 控制字符（多行文本保留换行与制表），折叠首尾空白，超长截断。 */
function cleanText(value: unknown, max: number, options: { multiline?: boolean } = {}): string {
  if (value === undefined || value === null) return ''
  const text = String(value)
    .replace(options.multiline ? /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g : /[\u0000-\u001F\u007F]/g, '')
    .trim()
  return text.length > max ? text.slice(0, max) : text
}

/** 只收 http(s) 绝对地址；其余一律拒绝（javascript: / data: / file: 等不进审批负载）。 */
function safeUrl(value: unknown, max = 500): string | undefined {
  const text = cleanText(value, max)
  if (!text) return undefined
  let parsed: URL
  try { parsed = new URL(text) } catch { throw new Error(t('地址格式不合法：{value}', { value: text.slice(0, 80) })) }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error(t('地址只支持 http / https：{value}', { value: text.slice(0, 80) }))
  return parsed.toString()
}

function normalizeIp(raw: string): string {
  let ip = raw.trim().toLowerCase()
  if (ip.startsWith('::ffff:')) ip = ip.slice(7)
  if (ip === '::1') ip = '127.0.0.1'
  return ip
}

function ipToInt(ip: string): number | undefined {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return undefined
  return ((parts[0]! << 24) >>> 0) + (parts[1]! << 16) + (parts[2]! << 8) + parts[3]!
}

/** 可信代理判定：白名单条目为单个 IPv4 或 IPv4 CIDR；IPv6 / 其它形态只做字面相等。 */
function trustedProxies(): Array<{ literal: string; base?: number; mask?: number }> {
  return String(process.env.TRUSTED_PROXY_CIDRS ?? '')
    .split(',').map((item) => item.trim()).filter(Boolean)
    .map((item) => {
      const [base, bits] = item.split('/')
      const baseInt = ipToInt(base ?? '')
      if (baseInt === undefined) return { literal: item }
      const width = bits === undefined ? 32 : Number(bits)
      if (!Number.isInteger(width) || width < 0 || width > 32) return { literal: item }
      const mask = width === 0 ? 0 : (0xFFFFFFFF << (32 - width)) >>> 0
      return { literal: item, base: (baseInt & mask) >>> 0, mask }
    })
}

function isTrustedProxy(ip: string, proxies: Array<{ literal: string; base?: number; mask?: number }>): boolean {
  const value = ipToInt(ip)
  return proxies.some((entry) => entry.base !== undefined && entry.mask !== undefined && value !== undefined
    ? ((value & entry.mask) >>> 0) === entry.base
    : entry.literal === ip)
}

/** 请求来源地址：缺省 socket 地址；命中可信代理白名单时取 x-forwarded-for 最右侧的非可信一跳。 */
export function clientIpOf(exchange: HttpExchange): string {
  const socket = normalizeIp(String(exchange.raw.socket?.remoteAddress ?? 'unknown'))
  const proxies = trustedProxies()
  if (!proxies.length || !isTrustedProxy(socket, proxies)) return socket
  const header = exchange.headers['x-forwarded-for']
  const forwarded = (Array.isArray(header) ? header.join(',') : String(header ?? ''))
    .split(',').map((item) => normalizeIp(item)).filter(Boolean)
  for (let index = forwarded.length - 1; index >= 0; index--) {
    const hop = forwarded[index]!
    if (!isTrustedProxy(hop, proxies)) return hop
  }
  return forwarded[0] ?? socket
}

/** 机器主体 id：兼容 register 返回的 credential 形态（createMachineCredential 原始结果 principal.id / 精简形态 principalId）。 */
function credentialPrincipalId(credential: unknown): string | undefined {
  const record = (credential ?? {}) as { principalId?: string; principal?: { id?: string } }
  return record.principalId ?? record.principal?.id
}

export function registerIntakeRoutes(ctx: Context, deps: ConsoleRouteDeps): void {
  const { http, guarded, body, changeLog, caller } = deps

  const applications = (): Collection<IntakeApplication> => ctx.opsStorage.collection<IntakeApplication>('intake:applications')
  const rateWindows = (): Collection<RateWindow> => {
    const collection = ctx.opsStorage.collection<RateWindow>('intake:ratelimit')
    collection.uniqueOn('intake_rate_key', (item) => item.key)
    return collection
  }

  const now = () => new Date().toISOString()
  const audit = (entry: Record<string, unknown>) => { try { ctx.audit.record(entry as never) } catch { /* 审计面异常不阻断主流程 */ } }

  /** 生效状态：pending 超过申请有效期即过期；approved 未领取超过领取有效期同样过期（读侧推导，不回写历史）。 */
  const effectiveStatus = (app: IntakeApplication): IntakeApplication['status'] => {
    if (app.status === 'pending' && app.expiresAt < now()) return 'expired'
    if (app.status === 'approved' && app.claimExpiresAt && app.claimExpiresAt < now()) return 'expired'
    return app.status
  }

  /** 申请单视图：公开通道只回进度与结果坐标；登录态 / 审批人面额外带 approvalId（便于跳审批单）。凭证与领取码哈希永不出现在视图里。 */
  const view = (app: IntakeApplication, options: { approval?: boolean } = {}) => {
    const status = effectiveStatus(app)
    const approval = app.approvalId ? ctx.audit.approvals().get(app.approvalId) : undefined
    return {
      applyId: app.id, kind: app.kind, kindLabel: KIND_LABEL[app.kind], name: app.name, summary: app.summary,
      channel: app.channel, status, submittedAt: app.createdAt,
      expiresAt: app.expiresAt,
      ...(options.approval && app.approvalId ? { approvalId: app.approvalId } : {}),
      ...(options.approval && app.channel === 'public' && app.contact ? { contact: app.contact } : {}),
      ...(app.decidedAt ? { decidedAt: app.decidedAt } : {}),
      ...(status === 'rejected' || status === 'failed' ? { reason: app.reason ?? approval?.opinion ?? '' } : {}),
      // 资源坐标在通过后才回显；凭证永不经此返回
      ...(app.resourceId && (status === 'approved' || status === 'claimed') ? { resourceId: app.resourceId, resourceSlug: app.resourceSlug ?? '' } : {}),
      ...(app.claimExpiresAt ? { claimExpiresAt: app.claimExpiresAt } : {}),
      ...(app.claimedAt ? { claimedAt: app.claimedAt } : {}),
      ...(app.ownerId ? { ownerId: app.ownerId, ownerName: app.ownerName ?? '' } : {}),
    }
  }
  const publicView = (app: IntakeApplication) => view(app)

  // -- 入参白名单 ---------------------------------------------------------------
  const sanitize = (kind: IntakeKind, input: Record<string, unknown>) => {
    const name = cleanText(input['name'], 60)
    if (!name) throw new Error(t('名称不能为空'))
    const summary = cleanText(input['summary'], 200)
    // 各域 schema 多把 description 设为必填：未填时回落为简介，再回落为固定说明，避免审批执行期才因属性校验失败
    const description = cleanText(input['description'], 2000, { multiline: true }) || summary || t('自助入驻登记（申请名称：{name}）', { name })
    const contact = cleanText(input['contact'], 100)
    const detail: Record<string, unknown> = { description }
    if (kind === 'agent') {
      const model = cleanText(input['model'], 60) || 'deepseek-chat'
      ctx.agentRegistry.assertModelInCatalog(model)
      detail['model'] = model
      const autonomy = cleanText(input['autonomy'], 2)
      if (autonomy && !(AUTONOMY as readonly string[]).includes(autonomy)) throw new Error(t('自主等级须为 {values}', { values: AUTONOMY.join(' / ') }))
      if (autonomy) detail['autonomy'] = autonomy
      const riskLevel = cleanText(input['riskLevel'], 6) || 'medium'
      if (!(RISK_LEVELS as readonly string[]).includes(riskLevel)) throw new Error(t('风险等级须为 {values}', { values: RISK_LEVELS.join(' / ') }))
      detail['riskLevel'] = riskLevel
      const entryUrl = safeUrl(input['entryUrl'])
      if (entryUrl) detail['entryUrl'] = entryUrl
      // 不收系统提示词：平台不承担提示词版本台账职责（提示词与模型版本写进 description / tags，见 agent-onboarding 附）
    } else if (kind === 'app') {
      const appType = cleanText(input['appType'], 16) || 'web'
      if (!(APP_TYPES as readonly string[]).includes(appType)) throw new Error(t('应用类型须为 {values}', { values: APP_TYPES.join(' / ') }))
      detail['appType'] = appType
      const entryUrl = safeUrl(input['entryUrl'])
      if (entryUrl) detail['entryUrl'] = entryUrl
    } else if (kind === 'mcp') {
      const endpoint = safeUrl(input['endpoint'])
      if (!endpoint) throw new Error(t('MCP 服务地址（endpoint）必填，且只支持 http / https'))
      detail['endpoint'] = endpoint
      const transport = cleanText(input['transport'], 4) || 'http'
      if (transport !== 'http' && transport !== 'sse') throw new Error(t('MCP 传输须为 http 或 sse'))
      detail['transport'] = transport
      const tools = Array.isArray(input['tools']) ? input['tools'] : []
      if (tools.length > limits().mcpToolsMax) throw new Error(t('工具数量超过上限（{max}）', { max: String(limits().mcpToolsMax) }))
      const seen = new Set<string>()
      detail['tools'] = tools.slice(0, limits().mcpToolsMax).map((item) => {
        const tool = (item ?? {}) as Record<string, unknown>
        const toolName = cleanText(tool['name'], 64)
        if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(toolName)) throw new Error(t('工具名只允许字母、数字、_ . -（≤64）：{name}', { name: toolName || '(空)' }))
        if (seen.has(toolName)) throw new Error(t('工具名重复：{name}', { name: toolName }))
        seen.add(toolName)
        return { name: toolName, description: cleanText(tool['description'], 200), riskLevel: 'unknown' }
      })
    } else {
      const content = cleanText(input['content'], 20000, { multiline: true })
      if (!content) throw new Error(t('SKILL.md 内容（content）必填'))
      detail['content'] = content
      const tags = (Array.isArray(input['tags']) ? input['tags'] : []).slice(0, 10).map((tag) => cleanText(tag, 20)).filter(Boolean)
      if (tags.length) detail['tags'] = tags
      const category = cleanText(input['category'], 30)
      if (category) detail['category'] = category
    }
    return { name, summary, contact, detail }
  }

  /** 同名资产 / 同名在途申请去重（名称精确匹配，首尾空白已清理）。 */
  const assertNameAvailable = (kind: IntakeKind, name: string) => {
    const taken = kind === 'agent' ? ctx.resourceCore.list('agent').some((item) => item.name === name)
      : kind === 'app' ? ctx.resourceCore.list('app').some((item) => item.name === name)
        : kind === 'mcp' ? Boolean(ctx.mcpRegistry.services().findOne((item) => item.name === name))
          : Boolean(ctx.skillHub.skills().findOne((item) => item.name === name))
    if (taken) throw new Error(t('平台上已有同名{kind}：{name}', { kind: KIND_LABEL[kind], name }))
    const dup = applications().find((item) => item.kind === kind && item.name === name && effectiveStatus(item) === 'pending')
    if (dup.length > 0) throw new Error(t('同名{kind}已在入驻审批中（申请单 {id}），请等待审批结果', { kind: KIND_LABEL[kind], id: dup[0]!.id }))
  }

  const createApplication = (input: { kind: IntakeKind; channel: 'public' | 'member'; sourceIp: string; applicantUserId?: string; applicantName: string; actor: { id: string; name: string; type: 'human' | 'system' } }) => {
    const { kind } = input
    if (!INTAKE_KINDS.includes(kind)) throw new Error(t('kind 须为 agent / app / mcp / skill'))
    const { name, summary, contact, detail } = sanitize(kind, input as unknown as Record<string, unknown>)
    assertNameAvailable(kind, name)
    const cfg = limits()
    const pending = applications().find((item) => effectiveStatus(item) === 'pending')
    if (input.channel === 'public') {
      if (pending.length >= cfg.pendingMax) throw new Error(t('入驻申请待审数量已达上限（{max}），请稍后再试', { max: String(cfg.pendingMax) }))
      const sourcePending = pending.filter((item) => item.channel === 'public' && item.sourceIp === input.sourceIp).length
      if (sourcePending >= cfg.perSourcePendingMax) throw new Error(t('同一来源的在途申请已达上限（{max}）', { max: String(cfg.perSourcePendingMax) }))
      const windowStart = Math.floor(Date.now() / 3_600_000) * 3_600_000
      const key = `intake:${input.sourceIp}:${windowStart}`
      const window = rateWindows().findOne((item) => item.key === key)
      if (window && window.count >= cfg.perSourcePerHour) throw new Error(t('提交过于频繁（每小时最多 {max} 次），请稍后再试', { max: String(cfg.perSourcePerHour) }))
      if (window) rateWindows().update(window.id, { count: window.count + 1 })
      else rateWindows().insert({ id: newId('rl'), key, windowStart, count: 1 })
    }
    const claimCode = input.channel === 'public' ? generateSecret('ic') : ''
    const record = applications().insert({
      id: newId('itk'),
      kind, name, summary, detail, channel: input.channel,
      ...(input.applicantUserId ? { applicantUserId: input.applicantUserId } : {}),
      applicantName: input.applicantName,
      ...(contact && input.channel === 'public' ? { contact } : {}),
      sourceIp: input.sourceIp,
      claimCodeHash: claimCode ? sha256Hex(claimCode) : '',
      status: 'pending',
      expiresAt: new Date(Date.now() + cfg.applicationTtlDays * 86_400_000).toISOString(),
      createdAt: now(), updatedAt: now(),
    })
    // 审批负载只放摘要与申请单 id（执行器按 id 回读全文，SKILL.md / 提示词等长文本不进审批存储）
    const approval = ctx.audit.createApproval({
      kind: 'asset.intake',
      title: t('资产入驻：{kind}「{name}」', { kind: KIND_LABEL[kind], name }),
      payload: {
        applyId: record.id, kind, name, summary: summary || detail['description']?.toString().slice(0, 120) || '',
        channel: input.channel, applicant: input.applicantName,
        ...(input.channel === 'public' && contact ? { contact } : {}),
        ...(typeof detail['endpoint'] === 'string' ? { endpoint: detail['endpoint'] } : {}),
        ...(typeof detail['model'] === 'string' ? { model: detail['model'] } : {}),
        ...(Array.isArray(detail['tools']) ? { tools: (detail['tools'] as unknown[]).length } : {}),
        ...(typeof detail['appType'] === 'string' ? { appType: detail['appType'] } : {}),
      },
      requesterId: input.actor.id,
      requesterName: input.actor.name,
      riskLevel: 'medium',
      ...(input.applicantUserId ? { orgId: ctx.iam.users().get(input.applicantUserId)?.orgId } : {}),
    })
    const updated = applications().update(record.id, { approvalId: approval.id })
    audit({
      type: 'change', actorType: input.actor.type, actorId: input.actor.id, actorName: input.actor.name,
      action: 'asset.intake.apply', resourceType: 'intake', resourceId: record.id, resourceName: name, result: 'ok',
      detail: t('{kind} 自助入驻申请（{channel}），来源 {ip}，审批单 {approval}', { kind: KIND_LABEL[kind], channel: input.channel === 'public' ? t('公开通道') : t('登录态'), ip: input.sourceIp, approval: approval.id }),
    })
    ctx.platformBus.emit('asset.intake.applied', { applyId: record.id, kind, name, channel: input.channel, approvalId: approval.id })
    return { application: updated, approval, claimCode }
  }

  // -- 公开通道 -----------------------------------------------------------------
  /** 公开路由：与 guarded 同款的「返回值即响应」语义（http.register 本身不发送返回值，需显式 exchange.ok）。 */
  const publicRoute = (method: string, path: string, handler: (exchange: HttpExchange) => unknown, selfValidated = false) => {
    http.register(method, path, async (exchange) => {
      // 演示只读闸门（DEMO_MODE=1）：/api/intake/* 在 PUBLIC_PATHS 中，index.ts 的访问控制中间件
      // 在「公开路径直接放行」处就返回，走不到后面的演示只读分支 → 演示实例的公开入驻通道
      // 仍是可写的（实测 POST /api/intake/apply 200 并在数据目录落 pending 申请单）。
      // 与 docs/asset-intake-guide.md §5「演示模式写接口一律 405，公开通道同样关闭」对齐，此处补齐。
      if (isDemoMode()) {
        exchange.fail(405, 'DEMO_READONLY', t('演示模式为只读，不支持写操作。请自行部署后体验完整功能。'))
        return
      }
      const result = await handler(exchange)
      if (!exchange.res.writableEnded) exchange.ok(result)
    }, selfValidated ? { access: 'public', selfValidated: true } : { access: 'public' })
  }

  publicRoute('POST', '/api/intake/apply', (exchange) => {
    try {
      const input = body<Record<string, unknown>>(exchange)
      const result = createApplication({
        kind: input['kind'] as IntakeKind,
        channel: 'public',
        sourceIp: clientIpOf(exchange),
        applicantName: t('匿名申请'),
        actor: { id: 'intake-public', name: t('匿名申请（自助入驻）'), type: 'system' },
        ...(input as Record<string, unknown>),
      })
      return {
        applyId: result.application.id, kind: result.application.kind, status: 'pending', expiresAt: result.application.expiresAt,
        claimCode: result.claimCode,
        note: t('领取码只显示这一次：请与申请编号一起保存，用于查询进度与审批通过后一次性领取接入凭证'),
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      audit({ type: 'change', actorType: 'system', actorId: 'intake-public', actorName: t('匿名申请（自助入驻）'), action: 'asset.intake.apply', resourceType: 'intake', resourceId: '-', resourceName: String(body<Record<string, unknown>>(exchange)['name'] ?? '').slice(0, 60), result: 'error', detail: message })
      exchange.fail(/同名|上限|频繁/.test(message) ? 409 : 400, /同名|上限|频繁/.test(message) ? 'INTAKE_REJECTED' : 'BAD_REQUEST', message)
      return
    }
  })

  const requireClaimable = (exchange: HttpExchange): IntakeApplication | undefined => {
    const input = body<{ applyId?: string; claimCode?: string }>(exchange)
    const app = input.applyId ? applications().get(String(input.applyId)) : undefined
    // 领取码不符 / 申请单不存在 / 非公开单一律 401（不区分，不泄露申请单是否存在）
    if (!app || app.channel !== 'public' || !app.claimCodeHash || sha256Hex(String(input.claimCode ?? '')) !== app.claimCodeHash) {
      exchange.fail(401, 'INTAKE_CLAIM_CODE_INVALID', t('申请编号或领取码不正确'))
      return undefined
    }
    return app
  }

  publicRoute('POST', '/api/intake/status', (exchange) => {
    const app = requireClaimable(exchange)
    if (!app) return
    return publicView(app)
  }, true)

  /** 一次性领取：审批通过后把机器凭证轮换成一次性明文返回；重放 409、过期 410。 */
  const claim = (app: IntakeApplication, actor: { id: string; name: string; type: 'human' | 'system' }, surface: 'public' | 'member') => {
    const status = effectiveStatus(app)
    if (status === 'claimed') throw Object.assign(new Error(t('该申请的凭证已被领取过（一次性），如需重置请由负责人在控制台轮换机器凭证')), { status: 409, code: 'INTAKE_ALREADY_CLAIMED' })
    if (status === 'expired') throw Object.assign(new Error(t('领取已过期：申请单 {id} 的领取有效期已结束，请联系负责人重新轮换机器凭证', { id: app.id })), { status: 410, code: 'INTAKE_CLAIM_EXPIRED' })
    if (status !== 'approved') throw Object.assign(new Error(t('申请尚未通过审批（当前状态：{status}）', { status })), { status: 409, code: 'INTAKE_NOT_APPROVED' })
    const cfg = limits()
    let credential: { clientId: string; clientSecret: string } | null = null
    if ((app.kind === 'agent' || app.kind === 'app') && app.principalId) {
      const rotated = ctx.authn.rotateMachineCredential(app.principalId)
      credential = { clientId: rotated.principal.clientId!, clientSecret: rotated.clientSecret }
    }
    applications().update(app.id, { status: 'claimed', claimedAt: now() })
    audit({
      type: 'auth', actorType: actor.type, actorId: actor.id, actorName: actor.name,
      action: 'asset.intake.claim', resourceType: app.kind, resourceId: app.resourceId ?? app.id, resourceName: app.name, result: 'ok',
      detail: t('入驻凭证一次性领取（{surface}，申请单 {id}）', { surface: surface === 'public' ? t('公开通道') : t('登录态'), id: app.id }),
    })
    ctx.platformBus.emit('asset.intake.claimed', { applyId: app.id, kind: app.kind, resourceId: app.resourceId, by: actor.id })
    void cfg
    return {
      applyId: app.id, kind: app.kind, name: app.name, resourceId: app.resourceId, slug: app.resourceSlug ?? '',
      credential,
      note: app.kind === 'agent' || app.kind === 'app'
        ? t('clientSecret 只显示这一次；clientId 不变，之后可在控制台由负责人轮换。接入步骤见 /docs/agent-onboarding.md 或 /docs/app-onboarding.md')
        : t('该类资产不涉及机器凭证：MCP 服务已登记为草稿，Skill 已进入扫描与上架审批流程，由负责人在控制台继续'),
    }
  }

  publicRoute('POST', '/api/intake/claim', (exchange) => {
    const app = requireClaimable(exchange)
    if (!app) return
    try {
      return claim(app, { id: app.id, name: t('匿名申请人（{name}）', { name: app.name }), type: 'system' }, 'public')
    } catch (error) {
      const status = (error as { status?: number }).status ?? 400
      exchange.fail(status, (error as { code?: string }).code ?? 'BAD_REQUEST', error instanceof Error ? error.message : String(error))
      return
    }
  }, true)

  // -- 登录态通道 ---------------------------------------------------------------
  guarded('POST', '/api/intake/mine', 'asset.intake', (exchange) => {
    const info = caller(exchange)
    const input = body<Record<string, unknown>>(exchange)
    const user = info.userId ? ctx.iam.users().get(info.userId) : undefined
    if (!info.userId || !user) throw new Error(t('仅人类账号可提交入驻申请（机器身份请走公开通道或由负责人代为登记）'))
    const result = createApplication({
      ...(input as Record<string, unknown>),
      kind: input['kind'] as IntakeKind,
      channel: 'member',
      sourceIp: clientIpOf(exchange),
      applicantUserId: user.id,
      applicantName: user.displayName ?? user.username ?? user.id,
      actor: { id: user.id, name: user.displayName ?? user.username ?? user.id, type: 'human' },
    })
    return { applyId: result.application.id, kind: result.application.kind, status: 'pending', expiresAt: result.application.expiresAt, approvalId: result.approval.id }
  })

  guarded('GET', '/api/intake/mine', 'asset.intake', (exchange) => {
    const info = caller(exchange)
    const mine = applications().find((item) => item.channel === 'member' && item.applicantUserId === info.userId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    return { total: mine.length, items: mine.map((item) => view(item, { approval: true })) }
  })

  guarded('POST', '/api/intake/mine/:id/claim', 'asset.intake', (exchange) => {
    const info = caller(exchange)
    const app = applications().get(exchange.params['id']!)
    if (!app || app.channel !== 'member' || app.applicantUserId !== info.userId) {
      exchange.fail(404, 'NOT_FOUND', t('申请单不存在：{id}', { id: exchange.params['id'] }))
      return
    }
    try {
      return claim(app, { id: info.userId ?? info.principalId, name: info.name, type: 'human' }, 'member')
    } catch (error) {
      const status = (error as { status?: number }).status ?? 400
      exchange.fail(status, (error as { code?: string }).code ?? 'BAD_REQUEST', error instanceof Error ? error.message : String(error))
      return
    }
  })

  // -- 审批人面：待审清单 + 负责人确认 --------------------------------------------
  guarded('GET', '/api/intake/applications', 'approval.read', (exchange) => {
    const statusFilter = exchange.query.get('status') ?? 'pending'
    const items = applications().find(() => true)
      .filter((item) => statusFilter === 'all' || effectiveStatus(item) === statusFilter)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    return { total: items.length, items: items.map((item) => view(item, { approval: true })) }
  })

  guarded('PUT', '/api/intake/applications/:id/owner', 'approval.decide', (exchange) => {
    const app = applications().get(exchange.params['id']!)
    if (!app) throw new Error(t('申请单不存在：{id}', { id: exchange.params['id'] }))
    if (effectiveStatus(app) !== 'pending') throw new Error(t('申请单已处理（{status}），不能再变更负责人', { status: effectiveStatus(app) }))
    const input = body<{ ownerId: string }>(exchange)
    const owner = ctx.iam.users().get(String(input.ownerId ?? '').trim())
    if (!owner || (owner.status !== undefined && owner.status !== 'active')) throw new Error(t('负责人须为在册且在职的账号'))
    const updated = applications().update(app.id, { ownerId: owner.id, ownerName: owner.displayName ?? owner.username ?? owner.id, ...(owner.orgId ? { orgId: owner.orgId } : {}) })
    changeLog(exchange, 'asset.intake.owner', 'intake', app.id, app.name, t('确认入驻负责人 → {name}（{id}）', { name: owner.displayName ?? owner.id, id: owner.id }))
    return view(updated, { approval: true })
  })

  // -- 审批执行器：通过即登记草稿资源 ---------------------------------------------
  const registerApproved = (app: IntakeApplication) => {
    const detail = app.detail
    // 属性按各域 schema 白名单落盘（未声明的键会被丢弃）：只传 schema 内字段；来源申请单以申请单的 resourceId 关联
    if (app.kind === 'agent') {
      const result = ctx.agentRegistry.register({
        name: app.name,
        attrs: { description: detail['description'], model: detail['model'], riskLevel: detail['riskLevel'], dataClass: 'internal',
          ...(typeof detail['autonomy'] === 'string' ? { autonomy: detail['autonomy'] } : {}),
          ...(typeof detail['entryUrl'] === 'string' ? { entryUrl: detail['entryUrl'] } : {}) },
        ownerId: app.ownerId!, ownerName: app.ownerName!, orgId: app.orgId!, withCredential: true,
      })
      // 初始 secret 在执行期即丢弃：领取时轮换出一次性明文（审批存储 / 申请单都不含 secret）
      // register 返回的 credential 是 createMachineCredential 的原始结果（主体记录 + clientId + secret），主体 id 取 principal.id
      return { resourceId: result.agent.id as string, slug: result.agent.slug as string, principalId: credentialPrincipalId(result.credential) }
    }
    if (app.kind === 'app') {
      const result = ctx.appRegistry.register({
        name: app.name,
        attrs: { description: detail['description'], appType: detail['appType'], ...(typeof detail['entryUrl'] === 'string' ? { entryUrl: detail['entryUrl'] } : {}) },
        ownerId: app.ownerId!, ownerName: app.ownerName!, orgId: app.orgId!, agentIds: [], withCredential: true,
      })
      return { resourceId: (result.app as { id: string }).id, slug: (result.app as { slug: string }).slug, principalId: credentialPrincipalId(result.credential) }
    }
    if (app.kind === 'mcp') {
      // 标识：名称的 ASCII 片段（中文名可能只剩几个字符甚至为空）→ 为空或已占用时拼申请单尾号，避免相互覆盖
      const baseSlug = app.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `intake-${app.id.slice(-6)}`
      const taken = (candidate: string) => Boolean(ctx.mcpRegistry.services().findOne((item) => item.slug === candidate))
      const slug = taken(baseSlug) ? `${baseSlug}-${app.id.slice(-6)}` : baseSlug
      const service = ctx.mcpRegistry.createService({
        name: app.name, slug, description: detail['description'] as string, endpoint: detail['endpoint'] as string, transport: detail['transport'] as 'http' | 'sse',
        mode: 'external', orgId: app.orgId!, owner: app.ownerName!, ownerId: app.ownerId,
        tools: (detail['tools'] as Array<{ name: string; description: string; riskLevel: 'unknown' }>).map((tool) => ({ ...tool, inputSchema: { type: 'object' } })),
        dataClass: 'internal', visibility: 'org',
      })
      return { resourceId: service.id, slug: service.slug }
    }
    const skill = ctx.skillHub.submit({
      name: app.name, summary: app.summary, description: detail['description'] as string, content: detail['content'] as string,
      ...(typeof detail['category'] === 'string' ? { category: detail['category'] } : {}),
      ...(Array.isArray(detail['tags']) ? { tags: detail['tags'] as string[] } : {}),
      authorId: app.ownerId!, authorName: app.ownerName!, orgId: app.orgId!,
    })
    return { resourceId: skill.id, slug: skill.slug }
  }

  ctx.effect(() => ctx.audit.registerExecutor('asset.intake', async (payload, approverId) => {
    const app = payload['applyId'] ? applications().get(String(payload['applyId'])) : undefined
    if (!app) throw new Error(t('入驻申请单不存在：{id}', { id: String(payload['applyId'] ?? '') }))
    const status = effectiveStatus(app)
    if (status !== 'pending') {
      if (status === 'expired') applications().update(app.id, { status: 'expired' })
      throw new Error(t('入驻申请已{state}，不可再执行（{id}）', { state: status === 'expired' ? t('过期') : t('处理'), id: app.id }))
    }
    const approver = ctx.iam.users().get(approverId)
    const approverName = approver?.displayName ?? approverId
    // 负责人：公开单取审批人确认的账号，未确认时由审批人代管；登录态单即申请人本人
    const ownerId = app.ownerId ?? app.applicantUserId ?? approverId
    const owner = ctx.iam.users().get(ownerId)
    if (!owner) throw new Error(t('入驻负责人账号不存在：{id}', { id: ownerId }))
    const orgId = app.orgId ?? owner.orgId ?? ctx.iam.orgs().findOne((org) => org.parentId === null)?.id ?? 'org_unknown'
    const staged = applications().update(app.id, {
      ...(app.ownerId ? {} : { ownerId: owner.id }),
      ownerName: owner.displayName ?? owner.username ?? owner.id,
      orgId, decidedAt: now(), decidedBy: approverId,
    })
    let registered: { resourceId: string; slug: string; principalId?: string }
    try {
      registered = registerApproved(staged)
    } catch (error) {
      // 登记失败：申请单转 failed（审批单已终态 failed，不能重批）——释放同名在途占位，申请人可重新提交
      applications().update(app.id, { status: 'failed', reason: error instanceof Error ? error.message : String(error) })
      throw error
    }
    const cfg = limits()
    const updated = applications().update(app.id, {
      status: 'approved', resourceId: registered.resourceId, resourceSlug: registered.slug,
      ...(registered.principalId ? { principalId: registered.principalId } : {}),
      claimExpiresAt: new Date(Date.now() + cfg.claimTtlHours * 3_600_000).toISOString(),
    })
    audit({
      type: 'change', actorType: 'human', actorId: approverId, actorName: approverName,
      action: 'asset.intake.approved', resourceType: app.kind, resourceId: registered.resourceId, resourceName: app.name, result: 'ok',
      detail: t('入驻审批通过并登记草稿（申请单 {id}，负责人 {owner}，代管：{custody}）', { id: app.id, owner: updated.ownerName ?? '', custody: app.ownerId || app.channel === 'member' ? t('否') : t('是') }),
    })
    ctx.platformBus.emit('asset.intake.approved', { applyId: app.id, kind: app.kind, resourceId: registered.resourceId, ownerId: owner.id, by: approverId })
    return { ok: true, applyId: app.id, kind: app.kind, resourceId: registered.resourceId, slug: registered.slug, owner: updated.ownerName }
  }))

  // 驳回同步：审批引擎只调用「通过」执行器，驳回经 ApprovalDecided 事件回写申请单状态与原因
  ctx.effect(() => ctx.platformBus.on('approval.decided', (event) => {
    const payload = (event ?? {}) as { approvalId?: string; approved?: boolean; approverId?: string }
    if (payload.approved !== false || !payload.approvalId) return
    const app = applications().findOne((item) => item.approvalId === payload.approvalId)
    if (!app || app.status !== 'pending') return
    const approval = ctx.audit.approvals().get(payload.approvalId)
    applications().update(app.id, { status: 'rejected', decidedAt: now(), decidedBy: payload.approverId ?? approval?.approverId, reason: approval?.opinion ?? '' })
    audit({ type: 'change', actorType: 'human', actorId: payload.approverId ?? approval?.approverId ?? '', actorName: approval?.approverName ?? '', action: 'asset.intake.rejected', resourceType: 'intake', resourceId: app.id, resourceName: app.name, result: 'ok', detail: t('入驻申请被驳回：{reason}', { reason: approval?.opinion ?? '' }) })
    ctx.platformBus.emit('asset.intake.rejected', { applyId: app.id, approvalId: payload.approvalId, by: payload.approverId })
  }))
}
