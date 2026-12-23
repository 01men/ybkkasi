/**
 * REST 鉴权门共享模块（R5 鉴权样板收敛，REFACTOR-2026-10-13，2026-10-13）。
 *
 * 此前 CallerInfo + requirePermission + guarded + body + changeLog 在
 * plugin-console / plugin-panel-core / plugin-flow-core / plugin-dingtalk-bridge
 * 四处近似重复（逐字同构的 guarded/body，字段窄化不一的 CallerInfo）——
 * 单点修复、单点审计收敛于此。principal 的构造仍在 console 鉴权中间件
 * （唯一权威写入点，见 plugin-console/src/index.ts），本模块只消费。
 *
 * 依赖方向：platform-core 不反向依赖业务插件——audit 经最小结构类型注入
 * （调用方 ctx 结构化满足即可）；未注入 audit 的插件不得调用 changeLog
 * （构造时缺 audit 则 changeLog 快速失败，防静默丢审计——B1 后 flow-core 已注入 audit）。
 */
import type { HttpExchange, HttpHandler, RouteAuthDecl } from './http.ts'
import type { WorkCallerRef } from './workforce-port.ts'
import { toWorkCallerRef, unifiedFromCaller } from './principal.ts'
import { t } from '../../platform-i18n/src/index.ts'

/** 调用方身份（console 鉴权中间件写入 exchange.principal 的完整结构） */
export interface CallerInfo {
  kind: 'human' | 'machine'
  principalId: string
  userId?: string
  /** machine 专属：凭证关联资源（refType=agent 时 modelgw 等调用以 agent:<refId> 为计量主体）。 */
  refType?: string
  refId?: string
  name: string
  permissions: string[]
  actChain: Array<{ name: string; type: string }>
}

/** 最小结构宿主：业务插件的 ctx 均结构化满足（不引入对具体服务的类型依赖） */
export interface RestGateHost {
  httpServer: { register(method: string, pattern: string, handler: HttpHandler, auth?: RouteAuthDecl): unknown }
  platformBus: { emit(event: string, payload: unknown): unknown }
  audit?: { record(entry: Record<string, unknown>): unknown }
}

export interface RestGate {
  /** 取调用方身份（principal 由 console 鉴权中间件先行写入） */
  caller(exchange: HttpExchange): CallerInfo
  /** 权限判定：缺权限 403 + audit.authz.denied 留痕（RBAC 探针的判定面） */
  requirePermission(exchange: HttpExchange, point: string): boolean
  /** 注册权限保护路由（H5：声明经 register 自动汇入路由×权限矩阵） */
  guarded(method: string, path: string, permission: string, handler: (exchange: HttpExchange) => unknown | Promise<unknown>): void
  /** 请求体解析（宽松转换） */
  body<T extends Record<string, any>>(exchange: HttpExchange): T
  /** 变更审计留痕（要求宿主注入 audit，缺审计时快速失败） */
  changeLog(exchange: HttpExchange, action: string, resourceType: string, resourceId: string, resourceName: string, detail?: string): void
  /** 审计主体 id（人类取 userId，机器取 principalId） */
  actorOf(exchange: HttpExchange): string
}

/**
 * 权限点蕴含表（2026-10-17 演示模式批次）：键为业务点，值为蕴含它的基线点——
 * 持有基线点即视为持有业务点。
 *
 *   console.read（控制台只读基线：工作台聚合/通知/平台信息/工具目录/最近调用）
 *     ← console.login（登录会话基线，所有可登录角色必持）
 *
 * 动机：这批纯读路由此前声明 console.login，「登录会话」语义与「可读工作台」
 * 并不精确对齐，且免登演示态（DEMO_MODE=1，见 plugin-console demo-mode.ts）
 * 的只读白名单不含登录级点，访客打不开工作台首屏。路由改声明 console.read 后，
 * 判定面补本蕴含规则，存量真实用户令牌（只签了 console.login，含升级前签发的旧令牌）
 * 无需重签即零感知通过——带 Bearer 的请求行为完全不变。
 * 前端 session.can()（plugin-console/public/js/api.js）有同款镜像规则，两处须同步改。
 */
const IMPLIED_POINTS: Record<string, string> = { 'console.read': 'console.login' }
// 蕴含表导出（W3-T5）：/mcp bridge tools/list 过滤等非 REST 面与 REST requirePermission
// 单点同源（此前 platform-core 冻结期只能借桩 host 探针间接取布尔，现可直接消费）。
// I1-5（2026-12-24）起本常量只是注册表的静态种子快照——运行期权威数据在下方
// impliedByRegistry（plugin-iam 装配期经 registerImpliedPoints 注入写/治理→读闭包），
// 新代码请消费 permissionPointAllows / impliedPointsFor，不要遍历本常量。
export { IMPLIED_POINTS }

/**
 * 蕴含规则注册表（I1-5 写→读闭包，2026-12-24）：target → 持有即视同持有的基线点集合。
 * 静态种子 = 演示态批次的两条既有规则（console.read ← console.login）；plugin-iam 装配期
 * 按权限目录推导「写/治理点 → 同前缀读点」并经 registerImpliedPoints 注入——platform-core
 * 不反向依赖业务插件的目录（依赖方向铁律），注册表把「规则在哪定义」与「规则怎么判」解耦。
 * 判定面（permissionPointAllows）与前端镜像（plugin-console/public/js/api.js session.can()，
 * 经登录响应 impliedPermissions 下发同一闭包展开）两处须同步改。
 */
const impliedByRegistry = new Map<string, Set<string>>([
  ['console.read', new Set(['console.login'])],
])

/** 蕴含注册表缓存的展开闭包（registerImpliedPoints 写入时整体失效）。 */
const providersClosureCache = new Map<string, Set<string>>()

/** 递归展开 target 的全部基线点（含传递闭包；seen 防环，注册表规则不构成环时为单层展开）。 */
function providersOf(point: string, seen: Set<string> = new Set()): Set<string> {
  const cached = providersClosureCache.get(point)
  if (cached) return cached
  const result = new Set<string>()
  const direct = impliedByRegistry.get(point)
  if (direct) {
    for (const provider of direct) {
      if (seen.has(provider)) continue
      seen.add(provider)
      result.add(provider)
      for (const transitive of providersOf(provider, seen)) result.add(transitive)
    }
  }
  providersClosureCache.set(point, result)
  return result
}

/** 装配期注入蕴含规则（target → 持有任一 provider 即视同持有 target）。 */
export function registerImpliedPoints(mapping: Record<string, string | readonly string[]>): void {
  for (const [point, providers] of Object.entries(mapping)) {
    const list = typeof providers === 'string' ? [providers] : providers
    const set = impliedByRegistry.get(point) ?? new Set<string>()
    for (const provider of list) set.add(provider)
    impliedByRegistry.set(point, set)
  }
  providersClosureCache.clear()
}

/**
 * 蕴含展开（I1-5）：给定实际持有的权限集合，返回经蕴含规则（含传递闭包）额外视同持有的
 * 业务点——登录/会话响应用它下发 impliedPermissions，前端 session.can() 镜像消费，
 * 前后端与 permissionPointAllows 单点同源。持 '*' 者本就全通，返回空。
 */
export function impliedPointsFor(permissions: string[]): string[] {
  if (permissions.includes('*')) return []
  const targets: string[] = []
  for (const point of impliedByRegistry.keys()) {
    if (permissions.includes(point)) continue
    for (const provider of providersOf(point)) {
      if (permissions.includes(provider)) {
        targets.push(point)
        break
      }
    }
  }
  return targets.sort()
}

/**
 * 权限点判定的共享纯函数（MCP 治理契约 §8/§11，W3-T5 导出）：与 requirePermission
 * 同一判定面（'*' 直通 / 点直持 / 蕴含闭包命中），供非 REST 面（如 /mcp bridge 的
 * tools/list 过滤探针）单点复用——注册表导出后不再需要借
 * createRestGate 的桩 host 间接取布尔（platform-core 冻结期的过渡实现已可替换）。
 *
 * 逗号任一（B12，2026-12-01）：point 可写成 `'agent.approve,agent.offline'`——任一项满足即放行，
 * 每一项各自再走蕴含闭包。此前一个工具需要「A 或 B」时表达不了，只能在调用点手写判断；
 * 路由声明里的逗号写法（transition 路由的 auth 矩阵登记）现在与判定面语义一致。
 */
export function permissionPointAllows(permissions: string[], point: string): boolean {
  const alternatives = point.split(',').map((item) => item.trim()).filter(Boolean)
  return alternatives.some((candidate) => {
    if (permissions.includes('*') || permissions.includes(candidate)) return true
    for (const provider of providersOf(candidate)) {
      if (permissions.includes(provider)) return true
    }
    return false
  })
}

export function createRestGate(ctx: RestGateHost): RestGate {
  const caller = (exchange: HttpExchange): CallerInfo => exchange.principal as CallerInfo

  const requirePermission = (exchange: HttpExchange, point: string): boolean => {
    const info = caller(exchange)
    // 判定面单点收敛（W3-T5）：蕴含表与布尔判定在上方 permissionPointAllows，本处只补副作用
    if (permissionPointAllows(info.permissions, point)) return true
    ctx.platformBus.emit('audit.authz.denied', {
      actorId: info.userId ?? info.principalId,
      actorName: info.name,
      point,
      path: exchange.path,
    })
    exchange.fail(403, 'FORBIDDEN', t('缺少权限点 {point}，请联系管理员调整角色', { point }), { permission: point })
    return false
  }

  const guarded = (method: string, path: string, permission: string, handler: (exchange: HttpExchange) => unknown | Promise<unknown>): void => {
    ctx.httpServer.register(method, path, async (exchange) => {
      if (!requirePermission(exchange, permission)) return
      try {
        const result = await handler(exchange)
        if (!exchange.res.writableEnded) exchange.ok(result)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        exchange.fail(400, 'BAD_REQUEST', message)
      }
    }, { access: 'guarded', permission })
  }

  const body = <T extends Record<string, any>>(exchange: HttpExchange): T => (exchange.body ?? {}) as T

  const changeLog = (exchange: HttpExchange, action: string, resourceType: string, resourceId: string, resourceName: string, detail = ''): void => {
    if (!ctx.audit) throw new Error(t('changeLog 需要宿主注入 audit 服务（本插件未注入，禁止静默丢弃审计）'))
    const info = caller(exchange)
    ctx.audit.record({
      type: 'change',
      actorType: info.kind === 'human' ? 'human' : 'machine',
      actorId: info.userId ?? info.principalId,
      actorName: info.name,
      action,
      resourceType,
      resourceId,
      resourceName,
      result: 'ok',
      detail,
      ...(info.actChain.length > 0 ? { actChain: info.actChain } : {}),
    })
  }

  const actorOf = (exchange: HttpExchange): string => {
    const info = caller(exchange)
    return info.userId ?? info.principalId
  }

  return { caller, requirePermission, guarded, body, changeLog, actorOf }
}

/**
 * 已验证主体 → 工作策略调用者引用（WorkCallerRef，D01 additive）。
 *
 * 供各路由把 console 鉴权中间件写入的 exchange.principal（CallerInfo）交给
 * workforce 窄端口（ctx.workforcePolicy / gateManagedWork / workforce.claimWork）：
 * 身份一律取自令牌解析结果，禁止从请求体/查询参数组装。字段一一映射，
 * 缺省字段不产出（保持 WorkCallerRef 可选项语义）。不改动既有 RestGate 行为。
 *
 * MCP 治理收敛（契约 §2）：映射实现单点迁至 principal.ts（toWorkCallerRef），
 * 本函数仅做 CallerInfo → 统一主体的形状对齐后委托，对外行为不变。
 */
export function workCallerOf(info: CallerInfo): WorkCallerRef {
  return toWorkCallerRef(unifiedFromCaller(info))
}
