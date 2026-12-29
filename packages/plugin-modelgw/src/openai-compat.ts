/**
 * @dsh-ops/plugin-modelgw —— OpenAI 兼容面（P0-1 组合拼缝，2026-12-28）。
 *
 * 让 dsh（DeepSeek Harness）等外部 agent 宿主把平台模型网关当 OpenAI 上游：
 *   base_url 指向本实例 /v1（dsh 挂载形态为 /rq/v1）+ Bearer 平台令牌，即获得平台的
 *   鉴权 → 数据分级路由 → 预算熔断 → 用量计量（含 dsh 会话维度 contextId 归集）全链。
 *
 * 端点面（/v1 不在 /api 鉴权域，处理器自校验 Bearer——先例 plugin-uhp /v1/uhp/responses）：
 *   - GET  /v1/models            OpenAI 目录裸形态（resolveChannels internal+online 过滤）
 *   - POST /v1/chat/completions  OpenAI 兼容（非流式重组响应；流式 SSE 帧透传）
 *
 * 令牌口径（诚实边界）：
 *   - 人类用户（dsh 是本人 agent 宿主）：个人接入令牌 PAT（POST /api/authn/mcp-tokens，
 *     仅限本人，默认 30 天）——scopes 实时解析自带 modelgw.invoke；
 *   - 机器/数字员工实例：client-credentials 短时令牌（2h，到期重换取）——平台无机器长效
 *     key 机制，本面不新设（避免绕开 A5 的「机器不得自签长效令牌」口径）。
 *
 * 治理链复用：非流式直调 ctx.modelGateway.invoke、流式调 invokeStream——分级/预算/计量
 * 与 REST /api/modelgw/invoke 同一条链，本文件不复制任何闸门逻辑，只做协议形态翻译。
 *
 * 会话归集：x-ybk-session 头（^[A-Za-z0-9._:-]{1,128}$）→ usage contextId=dsh-session:<id>，
 * 与 A2A contextId 前缀命名空间区分（「数字员工 · dsh 会话」台账聚合键）。
 *
 * 支持字段子集：model/messages/max_tokens/temperature/stream——其余顶层字段不生效，
 * 以 x-ybk-ignored-fields 响应头显式回执（先例：UHP 记 ignored_fields，不静默吞）。
 */
import type { Context } from '@deepseek-ai/cordis'
import { lookupsFromHost, resolveUnifiedPrincipal, SESSION_HEADER, sessionContextOf } from '../../platform-core/src/index.ts'
import type { HttpExchange } from '../../platform-core/src/http.ts'
import { t } from '../../platform-i18n/src/index.ts'
import type { VerifiedPrincipal } from '../../plugin-authn/src/index.ts'
import type { DataClass, ModelInvokeError } from './index.ts'

const DATA_CLASSES: readonly DataClass[] = ['public', 'internal', 'secret']
/** 本面支持转发的请求字段子集；其余顶层字段忽略并回执 ignored-fields。 */
const SUPPORTED_FIELDS = new Set(['model', 'messages', 'max_tokens', 'temperature', 'stream'])

/** 读可选头（数组取首值）。 */
function headerOf(exchange: HttpExchange, name: string): string {
  const raw = exchange.headers[name]
  return String((Array.isArray(raw) ? raw[0] : raw) ?? '').trim()
}

export const name = 'modelgw-openai-compat'
export const inject = ['httpServer', 'authn', 'iam', 'resourceCore', 'modelGateway', 'platformBus']

export function apply(ctx: Context) {
  // 命名约定：http 别名让 contract-lint 的路由字面量扫描器识别 http.register 声明面
  const http = ctx.httpServer

  // 统一 Principal 反查接线（与 console 鉴权中间件同款：principalOf/orgOf/tenant 解析）
  const principalLookups = lookupsFromHost({
    principalsGet: (id) => ctx.authn.principals().get(id),
    iamUserGet: (id) => ctx.iam.users().get(id),
    resourceGet: (kind, id) => ctx.resourceCore.get(kind, id) as { orgId?: string } | undefined,
    tenantOfOrg: (orgId) => ctx.iam.tenantOfOrg(orgId),
  })

  // 自校验端点必须自带审计（Q-27，先例 uhp denyAudit）：拒绝路径一律 audit.authz.denied 留痕
  const denyAudit = (exchange: HttpExchange, verified: VerifiedPrincipal | undefined, point: string, detail: string): void => {
    ctx.platformBus.emit('audit.authz.denied', {
      actorId: verified?.principal.id ?? '(anon)',
      actorName: verified?.principal.name ?? t('匿名请求'),
      point,
      path: exchange.path,
      detail,
    })
  }

  /** OpenAI 风格错误体（裸 JSON，无平台信封——OpenAI 客户端按 {error:{message}} 解析）。 */
  const failOpenAI = (exchange: HttpExchange, status: number, code: string, message: string, type = 'invalid_request_error'): void => {
    if (exchange.res.headersSent) return
    exchange.res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    exchange.res.end(JSON.stringify({ error: { message, type, code } }))
  }

  /** 平台/上游错误 → OpenAI 面状态码（语义映射，不吞原因文案）。 */
  const mapError = (error: unknown): { status: number; code: string; type: string } => {
    const err = error as (ModelInvokeError & { code?: string }) | undefined
    const message = error instanceof Error ? error.message : String(error)
    if (err?.code) return { status: 403, code: 'MODEL_GATE_DENIED', type: 'permission_error' }
    if (message.includes('预算熔断')) return { status: 429, code: 'QUOTA_EXCEEDED', type: 'rate_limit_error' }
    if (message.includes('模型不存在')) return { status: 404, code: 'MODEL_NOT_FOUND', type: 'invalid_request_error' }
    if (message.includes('已下线') || message.includes('未配置 endpoint')) return { status: 404, code: 'MODEL_UNAVAILABLE', type: 'invalid_request_error' }
    if (message.includes('数据分级越界')) return { status: 403, code: 'DATA_CLASS_DENIED', type: 'permission_error' }
    if (err?.kind === 'timeout') return { status: 504, code: 'UPSTREAM_TIMEOUT', type: 'server_error' }
    if (err?.kind === 'network') return { status: 502, code: 'UPSTREAM_UNAVAILABLE', type: 'server_error' }
    if (err?.kind === 'http' && typeof err.status === 'number') {
      return { status: Math.min(Math.max(err.status, 400), 599), code: 'UPSTREAM_ERROR', type: 'server_error' }
    }
    return { status: 500, code: 'INTERNAL_ERROR', type: 'server_error' }
  }

  const verifyCaller = (exchange: HttpExchange): VerifiedPrincipal | undefined => {
    const header = String(exchange.headers['authorization'] ?? '')
    const token = header.startsWith('Bearer ') ? header.slice(7) : header
    if (!token) {
      denyAudit(exchange, undefined, 'modelgw.invoke', t('缺少 Bearer 令牌'))
      failOpenAI(exchange, 401, 'MISSING_API_KEY', t('缺少 Bearer 令牌（OpenAI 兼容面要求平台令牌）'), 'authentication_error')
      return undefined
    }
    try {
      const verified = ctx.authn.verify(token)
      // P1-07 同款口径：服务专用委托令牌（aud=mcp:service:<slug>/plugin:<id>）不得用于
      // 本通用面——委托令牌只能触达其精确受众（MCP 数据面按 slug 强校验），防跨面串用
      if (verified.token.audience !== undefined) {
        denyAudit(exchange, verified, 'modelgw.invoke', t('委托令牌受众不匹配（{aud}）', { aud: verified.token.audience }))
        failOpenAI(exchange, 403, 'TOKEN_AUDIENCE_MISMATCH', t('该令牌绑定了专用受众（{aud}），不能用于 OpenAI 兼容面；请使用登录会话/PAT 或 client-credentials 令牌', { aud: verified.token.audience }), 'authentication_error')
        return undefined
      }
      if (!verified.scopes.includes('modelgw.invoke') && !verified.scopes.includes('*')) {
        denyAudit(exchange, verified, 'modelgw.invoke', t('缺少权限点 modelgw.invoke'))
        failOpenAI(exchange, 403, 'INSUFFICIENT_PERMISSION', t('缺少权限点 modelgw.invoke（模型网关调用）'), 'authentication_error')
        return undefined
      }
      return verified
    } catch (error) {
      denyAudit(exchange, undefined, 'modelgw.invoke', t('令牌校验失败'))
      failOpenAI(exchange, 401, 'INVALID_API_KEY', error instanceof Error ? error.message : String(error), 'authentication_error')
      return undefined
    }
  }

  // -- GET /v1/models：OpenAI 目录裸形态（internal 分级 + online 过滤） ----------------------
  http.register('GET', '/v1/models', (exchange) => {
    const verified = verifyCaller(exchange)
    if (!verified) return
    const channels = ctx.modelGateway.resolveChannels('internal', { onlineOnly: true })
    if (exchange.res.headersSent) return
    exchange.res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    exchange.res.end(JSON.stringify({
      object: 'list',
      data: channels.available.map((model) => ({
        id: model.slug,
        object: 'model',
        created: Math.floor(new Date(model.createdAt ?? Date.now()).getTime() / 1000),
        owned_by: model.provider,
      })),
    }))
  })

  // -- POST /v1/chat/completions：OpenAI 兼容（非流式重组 / 流式 SSE 透传） -----------------
  http.register('POST', '/v1/chat/completions', async (exchange) => {
    const verified = verifyCaller(exchange)
    if (!verified) return

    const raw = (exchange.body ?? {}) as Record<string, unknown>
    const model = typeof raw['model'] === 'string' ? raw['model'] : ''
    if (model === '') {
      failOpenAI(exchange, 400, 'MODEL_REQUIRED', t('缺少 model 字段（OpenAI 兼容面按模型 slug 路由）'))
      return
    }
    const messages = Array.isArray(raw['messages'])
      ? (raw['messages'] as Array<{ role?: unknown; content?: unknown }>)
      : []
    if (messages.length === 0 || messages.some((item) => typeof item.role !== 'string')) {
      failOpenAI(exchange, 400, 'MESSAGES_REQUIRED', t('messages 必填（非空数组，逐条含 role 字符串）'))
      return
    }
    // 支持子集之外的顶层字段不生效——显式回执，不静默吞（先例：UHP ignored_fields）
    const ignoredFields = Object.keys(raw).filter((key) => !SUPPORTED_FIELDS.has(key))
    if (ignoredFields.length > 0) exchange.res.setHeader('x-ybk-ignored-fields', ignoredFields.join(','))

    let contextId: string | undefined
    try {
      contextId = sessionContextOf(exchange.headers[SESSION_HEADER])
    } catch (error) {
      failOpenAI(exchange, 400, 'BAD_SESSION_HEADER', error instanceof Error ? error.message : String(error))
      return
    }
    const dataClassRaw = headerOf(exchange, 'x-ybk-data-class')
    if (dataClassRaw !== '' && !DATA_CLASSES.includes(dataClassRaw as DataClass)) {
      failOpenAI(exchange, 400, 'BAD_DATA_CLASS', t('x-ybk-data-class 仅接受 public/internal/secret'))
      return
    }

    // 主体/组织装配：与 REST /api/modelgw/invoke 同口径（身份只取令牌解析结果，禁请求体组装）
    const unified = await resolveUnifiedPrincipal(verified, principalLookups)
    const subject = unified.kind === 'human'
      ? `user:${unified.userId ?? unified.principalId}`
      : unified.kind === 'agent' && unified.agentId
        ? `agent:${unified.agentId}`
        : unified.kind === 'app' && unified.appId
          ? `app:${unified.appId}`
          : `app:${unified.principalId}`
    // 组织归口（uhp /v1/uhp/responses 同款先例：unified.orgId 对 human 主体不可靠——
    // resolveUnifiedPrincipal 的 orgOf 按 kind='user' 分支匹配而 human 主体 kind='human'，
    // 历史上从未解析成功，控制台各面都是自带 iam/resourceCore 反查兜底）：
    // human→iam 用户组织；机器 agent→Agent 资源归属；external（connect 接入的 dsh 实例等）
    // 允许 x-ybk-org 显式指定（须为已登记组织 id）；缺省回落平台根组织（ops.ts 先例）
    const orgHeader = headerOf(exchange, 'x-ybk-org')
    // 显式指定的归口组织必须已登记：此前未登记 id 被静默忽略并回落平台根组织——用量记到别的组织
    // 账上而调用方毫无感知（与本面「子集外字段显式回执、非法头 400」的口径不一致）
    const orgByHeader = orgHeader !== '' ? ctx.iam.orgs().findOne((org) => org.id === orgHeader) : undefined
    if (orgHeader !== '' && !orgByHeader) {
      failOpenAI(exchange, 400, 'ORG_NOT_FOUND', t('x-ybk-org 指定的组织未登记：{org}', { org: orgHeader }))
      return
    }
    const orgId = (unified.kind === 'human' && unified.userId ? ctx.iam.users().get(unified.userId)?.orgId : undefined)
      ?? (unified.kind === 'agent' && unified.agentId ? ctx.resourceCore.get('agent', unified.agentId)?.orgId : undefined)
      ?? orgByHeader?.id
      ?? ctx.iam.orgs().findOne((org) => org.parentId === null)?.id
      ?? ''
    if (orgId === '') {
      failOpenAI(exchange, 400, 'ORG_UNRESOLVED', t('调用者无可归属组织，且平台无根组织——请配置 x-ybk-org 或为调用主体登记组织归属'))
      return
    }

    const maxTokens = typeof raw['max_tokens'] === 'number' ? raw['max_tokens'] : undefined
    const temperature = typeof raw['temperature'] === 'number' ? raw['temperature'] : undefined
    const baseInput = {
      model,
      messages: messages as Array<{ role: string; content: string }>,
      orgId,
      subject,
      ...(unified.tenantId !== undefined ? { tenantId: unified.tenantId } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
      ...(dataClassRaw !== '' ? { dataClass: dataClassRaw as DataClass } : {}),
      ...(contextId !== undefined ? { contextId } : {}),
    }

    // -- 非流式：直调 invoke（治理链单点），重组 OpenAI 响应裸体 --------------------------
    if (raw['stream'] !== true) {
      try {
        const result = await ctx.modelGateway.invoke(baseInput)
        if (exchange.res.headersSent) return
        exchange.res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        exchange.res.end(JSON.stringify({
          id: `chatcmpl-${result.usageEventId ?? result.model}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: result.model,
          choices: [{ index: 0, message: { role: 'assistant', content: result.content }, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: result.inputTokens,
            completion_tokens: result.outputTokens,
            total_tokens: result.inputTokens + result.outputTokens,
          },
        }))
      } catch (error) {
        const mapped = mapError(error)
        failOpenAI(exchange, mapped.status, mapped.code, error instanceof Error ? error.message : String(error), mapped.type)
      }
      return
    }

    // -- 流式：invokeStream 透传上游 SSE 帧（原样字节），结束后按实测 usage 计量 -----------
    const res = exchange.res
    let clientClosed = false
    res.on('close', () => { clientClosed = true })
    // 响应头延迟到「上游已应答 2xx」（onOpen）或首帧才提交。此前 writeHead(200) 先行 → headersSent
    // 恒为 true，catch 里的「首字节前失败」分支是死代码：越级 / 熔断 / 模型不存在 / 上游 5xx /
    // 连接被拒一律退化成 HTTP 200 + SSE 错误帧（UPSTREAM_STREAM_ERROR），按状态码判错的 OpenAI
    // 客户端会把治理拒绝当成一条成功流。治理本身有效（上游零调用、不入账），错的是协议面。
    const streamHeaders = {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      'connection': 'keep-alive',
      'x-accel-buffering': 'no',
    }
    let opened = false
    const open = (): void => {
      if (opened || clientClosed) return
      opened = true
      res.writeHead(200, streamHeaders)
    }
    try {
      await ctx.modelGateway.invokeStream(baseInput, (frame) => {
        open()
        if (!clientClosed && res.writable) res.write(frame)
      }, open)
      if (!clientClosed) { open(); res.end() }
    } catch (error) {
      // 首字节前失败：按 OpenAI 错误体返回（状态码经 mapError 语义映射）；流中失败：SSE 错误帧收尾
      // （客户端可感知中断原因——响应头已发出，状态码不可再改）
      if (!opened) {
        const mapped = mapError(error)
        failOpenAI(exchange, mapped.status, mapped.code, error instanceof Error ? error.message : String(error), mapped.type)
      } else if (!clientClosed) {
        res.write(`data: ${JSON.stringify({ error: { message: error instanceof Error ? error.message : String(error), code: 'UPSTREAM_STREAM_ERROR', type: 'server_error' } })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
      }
    }
  })
}
