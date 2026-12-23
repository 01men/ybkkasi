/**
 * Skill 市场域路由（R4 巨石拆分，REFACTOR-2026-10-13，2026-10-13）：
 * 自 plugin-console/index.ts 拆出——Skill 市场列表/详情/提交/两级审批/发布/编辑/
 * 资源包重传/弃用/删除/安装卸载/评分下载，以及 Skill 包存储配置（local/NAS 后端）。
 * 处理器逐字搬运（行为与迁出前一致）。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { HttpExchange } from '../../../platform-core/src/index.ts'
import type { SkillRecord, SkillVersion } from '../../../plugin-skillhub/src/index.ts'
import { t } from '../../../platform-i18n/src/index.ts'
import type { ConsoleRouteDeps } from './deps.ts'

/** 列表出口的版本元数据（SkillVersion 的子集 + hasPackage）。 */
type SkillVersionMeta = Pick<SkillVersion, 'version' | 'status' | 'changelog' | 'submittedAt'>
  & Partial<Pick<SkillVersion, 'publishedAt' | 'rejectedReason' | 'package'>>
  & { hasPackage: boolean }

/** Skill 列表项：记录级字段全量，versions 只含元数据（B3）。 */
type SkillListItem = Omit<SkillRecord, 'versions'> & { versions: SkillVersionMeta[] }

export function registerSkillRoutes(ctx: Context, deps: ConsoleRouteDeps): void {
  const { guarded, body, changeLog, caller } = deps

  /**
   * Skill 可见性裁决（安全审查 P1-02，2026-10-31）：列表/详情/下载共用同一判定——
   * 平台超管与审批/发布权限持有者全量；作者本人全量；其余按 visibility 收敛：
   *   'all' → 公开；'orgs' → 仅 targetOrgs 内的调用者；'groups'（前端未提供编辑面，
   *   存量数据按 fail-closed 处理）与在途项（待审批/扫描中/驳回）→ 仅作者与管理面可见。
   * 返回 true=可见；对不可见 Skill 的详情/下载/安装按不存在处理（不泄露存在性）。
   * A3（2026-12-01）：判定本体下沉到 skillHub.visibleTo（REST、工具面、面板、门户所有出口共用），
   * 'orgs' 的匹配升级为「调用者可达组织范围」——主归属 + 兼任 + 祖先链（向下共享）。
   */
  const viewerOf = (exchange: HttpExchange) => ctx.skillHub.viewerOf(caller(exchange))
  const skillVisibleTo = (skill: SkillRecord, exchange: HttpExchange): boolean =>
    ctx.skillHub.visibleTo(skill, viewerOf(exchange))

  /** 不可见一律按不存在处理（与「真不存在」同一文案同一状态码，不泄露存在性）。 */
  const requireVisible = (skill: SkillRecord, exchange: HttpExchange): SkillRecord => {
    if (!skillVisibleTo(skill, exchange)) throw new Error(t('Skill 不存在：{id}', { id: skill.id }))
    return skill
  }

  /** 取用计量的主体类型（C3）：机器主体按凭证关联资源归因（agent: / app:），不恒记成个人。 */
  const fetchSubjectOf = (info: ReturnType<typeof caller>): 'user' | 'agent' | 'app' => {
    if (info.kind !== 'machine') return 'user'
    return info.refType === 'agent' || info.refType === 'app' ? info.refType : 'user'
  }

  /** 非管理面/作者视角剔除版本内嵌包体（packageBase64 可达数十 MB 且为受控分发物，P1-02）。 */
  const stripPackages = (skill: SkillRecord): SkillRecord => ({
    ...skill,
    versions: skill.versions.map((version) => {
      const { packageBase64, ...rest } = version
      void packageBase64
      return { ...rest, hasPackage: Boolean(packageBase64) || Boolean(version.package) }
    }),
  })

  /** 视图出口：可见性裁决 + 按角色决定是否剔除包体（作者/审批/发布管理面保留完整记录）。 */
  const skillView = (skill: SkillRecord, exchange: HttpExchange): SkillRecord => {
    if (!skillVisibleTo(skill, exchange)) throw new Error(t('Skill 不存在：{id}', { id: skill.id }))
    const info = caller(exchange)
    const privileged = ctx.skillHub.isPrivileged(info.permissions)
      || skill.authorId === (info.userId ?? info.principalId)
    return privileged ? skill : stripPackages(skill)
  }

  /**
   * 列表出口的版本投影（B3，2026-12-01）：只回版本元数据。SKILL.md 全文、扫描发现、审批记录与
   * 包体走详情接口（GET /api/skills/:id）与受控下载通道——此前列表整条透传，市场一次拉取
   * 带回全部版本的全文，作者 / 审批面视角还内联数十 MB 的 packageBase64。
   * hasPackage 按实际有无包给出（此前剔除包体时无条件标 true）。
   */
  const toListItem = (skill: SkillRecord): SkillListItem => ({
    ...skill,
    versions: skill.versions.map((version) => ({
      version: version.version,
      status: version.status,
      changelog: version.changelog,
      submittedAt: version.submittedAt,
      ...(version.publishedAt ? { publishedAt: version.publishedAt } : {}),
      ...(version.rejectedReason ? { rejectedReason: version.rejectedReason } : {}),
      ...(version.package ? { package: version.package } : {}),
      hasPackage: Boolean(version.packageBase64) || Boolean(version.package),
    })),
  })

  /** 列表视图：可见性裁决 + 轻量投影（市场 / 我的提交 / 待审批三个子视图同一口径）。 */
  const listView = (skill: SkillRecord, exchange: HttpExchange): SkillListItem => {
    if (!skillVisibleTo(skill, exchange)) throw new Error(t('Skill 不存在：{id}', { id: skill.id }))
    return toListItem(skill)
  }

  /**
   * 市场卡片热力（设计适配规格 5.3，2026-10-14）：每个 Skill 近 30 日每日调用次数 heat[30]。
   * 数据源=usage 真实聚合（callsTrend 只读方法，calls 口径=calls 米求和、无该米事件按 1 计）；
   * 计量管道接入前的下载流水不回填（与 /api/skills/usage-heatmap 的回填口径不同——
   * 台账口径只认计量事件，避免同一次使用在两处重复计）；无数据全 0 数组。
   */
  const heatBySkill = (): { axis: string[]; bySkill: Map<string, number[]> } => {
    const axis: string[] = []
    for (let i = 29; i >= 0; i--) axis.push(new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10))
    const from = new Date(Date.now() - 30 * 86_400_000).toISOString()
    const bySkill = new Map<string, number[]>()
    for (const row of ctx.usage.callsTrend(from, 'skill:')) {
      const skillId = row.resource.slice('skill:'.length)
      const dayIndex = axis.indexOf(row.day)
      if (dayIndex < 0) continue
      const cells = bySkill.get(skillId) ?? Array<number>(30).fill(0)
      cells[dayIndex]! += row.calls
      bySkill.set(skillId, cells)
    }
    return { axis, bySkill }
  }

  // -- Skill 市场 ---------------------------------------------------------
  guarded('GET', '/api/skills', 'skill.read', (exchange) => {
    // heat[30] 只在默认市场列表（无 mine/pending 收敛）时附带——两个子视图不渲染热力，省一次聚合
    const withHeat = exchange.query.get('mine') !== '1' && exchange.query.get('pending') !== '1'
    const heat = withHeat ? heatBySkill() : undefined
    const enrich = (skill: SkillListItem) => ({
      ...skill,
      ...(heat ? { heat: heat.bySkill.get(skill.id) ?? Array<number>(30).fill(0) } : {}),
    })
    if (exchange.query.get('mine') === '1') {
      const info = caller(exchange)
      return { skills: ctx.skillHub.skills().find((skill) => skill.authorId === (info.userId ?? info.principalId)).map((skill) => enrich(listView(skill, exchange))) }
    }
    if (exchange.query.get('pending') === '1') {
      // P1-02：在途清单（待审批/扫描中/驳回）只对作者本人与审批/发布管理面开放——
      // 普通成员（skill.read）此前可见全部在途项及其完整内容
      const info = caller(exchange)
      const gatekeeper = ctx.skillHub.isPrivileged(info.permissions)
      return { skills: ctx.skillHub.skills().find((skill) => ['pending_approval', 'scanning', 'rejected'].includes(skill.status))
        .filter((skill) => gatekeeper || skill.authorId === (info.userId ?? info.principalId))
        .map((skill) => enrich(listView(skill, exchange))) }
    }
    // 市场列表含在途项（待审批/扫描中，排最前带状态徽标）：审批人无需切页即可看到待办；
    // P1-02 / A3：可见性在服务层收敛（visibility + 在途项仅作者/管理面）；B3：只回版本元数据
    const skills = ctx.skillHub.search({
      q: exchange.query.get('q') ?? undefined,
      category: exchange.query.get('category') ?? undefined,
      tag: exchange.query.get('tag') ?? undefined,
      sort: (exchange.query.get('sort') ?? 'downloads') as 'downloads' | 'rating' | 'updated',
      includePending: true,
      viewer: viewerOf(exchange),
    }).map((skill) => enrich(toListItem(skill)))
    return { skills, categories: ctx.skillHub.categories(), ...(heat ? { heatAxis: heat.axis } : {}) }
  })

  guarded('GET', '/api/skills/:id', 'skill.read', (exchange) => {
    // P1-02：详情按同一可见性裁决，不可见按不存在处理（不泄露存在性）；可见但非作者/
    // 管理面时剔除版本包体（内容分发走受控下载通道）
    return skillView(ctx.skillHub.detail(exchange.params['id']!), exchange)
  })

  guarded('POST', '/api/skills', 'skill.submit', (exchange) => {
    const input = body<{ name: string; category?: string; tags?: string[]; summary?: string; description?: string; content: string; version?: string; changelog?: string; visibility?: 'all' | 'orgs' | 'groups'; applicableModels?: string[]; deps?: string[]; packageBase64?: string }>(exchange)
    const info = caller(exchange)
    // A2：署名与归属一律取令牌身份（resolveAuthor），解析不出归属组织即拒绝（此前机器主体回落 org_unknown）
    const author = ctx.skillHub.resolveAuthor(info)
    if (!author) throw new Error(t('无法解析调用者的归属组织，提交已拒绝（fail-closed）'))
    const skill = ctx.skillHub.submit({
      ...input,
      ...author,
      // A1：同名 Skill 已存在时，仅作者本人或管理员（* / skill.publish）可追加版本
      asAdmin: ctx.skillHub.canAppendForOthers(info.permissions),
    })
    return { id: skill.id, status: skill.status, findings: skill.versions.at(-1)?.findings ?? [], hasPackage: Boolean(skill.versions.at(-1)?.packageBase64) }
  })

  guarded('POST', '/api/skills/:id/approve', 'skill.approve', (exchange) => {
    const input = body<{ version?: string; decision: 'approve' | 'reject'; level: 'domain' | 'security'; opinion: string }>(exchange)
    const info = caller(exchange)
    const skill = ctx.skillHub.detail(exchange.params['id']!)
    const version = input.version ?? skill.currentVersion
    const result = input.decision === 'approve'
      ? ctx.skillHub.approve(skill.id, version, input.level, { id: info.userId ?? info.principalId, name: info.name }, input.opinion)
      : ctx.skillHub.reject(skill.id, version, { id: info.userId ?? info.principalId, name: info.name }, input.opinion)
    changeLog(exchange, `skill.approve.${input.decision}`, 'skill', skill.id, skill.name, `${input.level}: ${input.opinion}`)
    return result
  })

  guarded('POST', '/api/skills/:id/publish', 'skill.publish', async (exchange) => {
    const { version } = body<{ version?: string }>(exchange)
    const skill = ctx.skillHub.detail(exchange.params['id']!)
    const info = caller(exchange)
    // 真实账号标识（非显示名）：显示名（中文名）非账号，无法透传身份头，也会污染审计归属
    const result = await ctx.skillHub.publish(skill.id, version ?? skill.currentVersion, { id: info.userId ?? info.principalId, name: info.name })
    changeLog(exchange, 'skill.publish', 'skill', skill.id, skill.name)
    return result
  })

  /** 编辑已上架 Skill 的市场信息：仅作者本人或持 skill.publish 的管理员。 */
  guarded('PATCH', '/api/skills/:id', 'skill.submit', (exchange) => {
    const input = body<{ name?: string; category?: string; tags?: string[]; summary?: string; description?: string; visibility?: 'all' | 'orgs' | 'groups'; targetOrgs?: string[]; applicableModels?: string[]; deps?: string[]; cover?: string; authorName?: string }>(exchange)
    const info = caller(exchange)
    const skill = ctx.skillHub.detail(exchange.params['id']!)
    const asAdmin = info.permissions.includes('*') || info.permissions.includes('skill.publish')
    if (skill.authorId !== (info.userId ?? info.principalId) && !asAdmin) {
      exchange.fail(403, 'FORBIDDEN', t('仅 Skill 作者或平台管理员可编辑该 Skill 信息'))
      return
    }
    const result = ctx.skillHub.update(skill.id, input, { id: info.userId ?? info.principalId, name: info.name }, { asAdmin })
    changeLog(exchange, 'skill.update', 'skill', skill.id, result.name, t('编辑字段：{fields}', { fields: Object.keys(input).filter((key) => input[key as keyof typeof input] !== undefined).join('、') || t('无') }))
    return result
  })

  /** 重新手动上传当前已发布版本的 skill.zip 资源包（原地替换，版本号不变）。
   *  可随包提交 content（新的 SKILL.md 全文）：提交则先按上架同一套规则静态扫描，阻断级拒绝、原包不动（C3）。 */
  guarded('PUT', '/api/skills/:id/package', 'skill.submit', async (exchange) => {
    const { packageBase64, content } = body<{ packageBase64?: string; content?: string }>(exchange)
    if (!packageBase64) throw new Error(t('packageBase64 必填'))
    const info = caller(exchange)
    const skill = ctx.skillHub.detail(exchange.params['id']!)
    const asAdmin = info.permissions.includes('*') || info.permissions.includes('skill.publish')
    if (skill.authorId !== (info.userId ?? info.principalId) && !asAdmin) {
      exchange.fail(403, 'FORBIDDEN', t('仅 Skill 作者或平台管理员可更新该 Skill 资源包'))
      return
    }
    const result = await ctx.skillHub.replacePackage(skill.id, packageBase64, { id: info.userId ?? info.principalId, name: info.name }, { asAdmin, ...(content !== undefined ? { content } : {}) })
    const pkg = result.versions.find((item) => item.version === result.currentVersion)?.package
    changeLog(exchange, 'skill.package.replace', 'skill', skill.id, skill.name, t('v{version} 资源包重传（{storage}{size}）', { version: result.currentVersion, storage: pkg?.storage === 'nas' ? 'NAS' : t('平台本地'), size: pkg?.sizeBytes !== undefined ? t(' · {bytes}B', { bytes: pkg.sizeBytes }) : '' }) + (content !== undefined ? t('；已随包重扫') : t('；未随包重扫，已标记待复审')))
    return { skill: result, package: pkg }
  })

  /** 包复审（I1-6，2026-12-24）：清除「仅换包」（不带 SKILL.md 的原地替换）留下的待复审标记。
   *  复审口径 = skill.publish（上架/下架权，高于作者本人的 skill.submit）——作者换包、管理员复核。 */
  guarded('POST', '/api/skills/:id/package/review', 'skill.publish', (exchange) => {
    const skill = ctx.skillHub.detail(exchange.params['id']!)
    if (!skill.packageUnreviewed) throw new Error(t('该 Skill 没有待复审标记（仅「不带 SKILL.md 的原地换包」会置位）'))
    const result = ctx.skillHub.reviewPackage(skill.id)
    changeLog(exchange, 'skill.package.review', 'skill', skill.id, result.name, t('v{version} 包复审通过，清除待复审标记', { version: result.currentVersion }))
    return { skill: result }
  })

  guarded('POST', '/api/skills/:id/deprecate', 'skill.publish', (exchange) => {
    const { reason, force } = body<{ reason?: string; force?: boolean }>(exchange)
    if (!reason?.trim()) throw new Error(t('弃用必须填写原因（护栏要求，下架分析依赖该口径）'))
    const result = ctx.skillHub.deprecate(exchange.params['id']!, caller(exchange).name, reason, force)
    changeLog(exchange, 'skill.deprecate', 'skill', result.skill.id, result.skill.name, reason)
    return result
  })

  /** 删除 Skill：已弃用/强制下架/审批驳回可删；被未归档 Agent 引用时拒绝；审计数据保留。 */
  guarded('DELETE', '/api/skills/:id', 'skill.publish', (exchange) => {
    const id = exchange.params['id']!
    const skill = ctx.skillHub.skills().get(id)
    if (!skill) throw new Error(t('Skill 不存在：{id}', { id }))
    if (!['deprecated', 'offline', 'rejected'].includes(skill.status)) {
      throw new Error(t('当前状态 {status} 不可删除（仅已弃用/强制下架/审批驳回可删）', { status: skill.status }))
    }
    const referencing = ctx.resourceCore.dependencies().find((record) => record.kind === 'skill' && record.toId === id)
      .map((record) => ctx.resourceCore.get('agent', record.fromId))
      .filter((agent) => agent !== undefined && agent.status !== 'archived')
    if (referencing.length > 0) {
      throw new Error(t('该 Skill 仍被 {names} 引用，请先卸载或归档相关 Agent', { names: referencing.map((agent) => agent!.name).join('、') }))
    }
    ctx.skillHub.purge(id)
    changeLog(exchange, 'skill.delete', 'skill', id, skill.name)
    return { deleted: true }
  })

  guarded('POST', '/api/skills/:id/install', 'skill.install', (exchange) => {
    const { agentId, version } = body<{ agentId: string; version?: string }>(exchange)
    // A3：不可见的 Skill 按不存在处理（此前 install 绕过可见性裁决）。
    // 注：安装会回填目标 Agent 的关联 Skill，但不校验调用者对该 Agent 的管理权——
    // 「开发者把市场 Skill 装进同部门 Agent」是既有产品路径（见 selftest Skill 流水线段），
    // 是否收口为 Agent 管理权属产品决策，不在本轮 A 类清单范围内。
    const skill = requireVisible(ctx.skillHub.detail(exchange.params['id']!), exchange)
    const result = ctx.skillHub.install(skill.id, version ?? skill.currentVersion, agentId, caller(exchange).name)
    changeLog(exchange, 'skill.install', 'skill', skill.id, skill.name, `→ ${agentId}`)
    return result
  })

  guarded('POST', '/api/skills/:id/uninstall', 'skill.install', (exchange) => {
    const { agentId } = body<{ agentId: string }>(exchange)
    ctx.skillHub.uninstall(exchange.params['id']!, agentId)
    return { uninstalled: true }
  })

  guarded('POST', '/api/skills/:id/rate', 'skill.read', (exchange) => {
    const { stars } = body<{ stars: number }>(exchange)
    const info = caller(exchange)
    // A3：评分只对调用者可见的 Skill 开放（此前 rate 路由绕过可见性裁决）
    requireVisible(ctx.skillHub.detail(exchange.params['id']!), exchange)
    return ctx.skillHub.rate(exchange.params['id']!, info.userId ?? info.principalId, stars)
  })

  guarded('POST', '/api/skills/:id/download', 'skill.read', (exchange) => {
    const { version } = body<{ version?: string }>(exchange)
    const info = caller(exchange)
    // P1-02：包下载按同一可见性裁决（普通成员只能拿可见 Skill 的包，跨组织/受限项拒绝）
    const skill = requireVisible(ctx.skillHub.detail(exchange.params['id']!), exchange)
    const result = ctx.skillHub.download(skill.id, version ?? skill.currentVersion, { id: info.userId ?? info.principalId, name: info.name }, { subjectType: fetchSubjectOf(info) })
    // 使用留痕（2026-11-02）：下载即使用事实，逐次落审计（成员经 actorId 关联）
    changeLog(exchange, 'skill.download', 'skill', skill.id, skill.name, `v${version ?? skill.currentVersion} · by=${info.name}`)
    return result
  })

  /** skill.zip 包下载：与 NAS 上架产物同源（提交携带的原始包或 SKILL.md 现场打包）。 */
  guarded('GET', '/api/skills/:id/package', 'skill.read', (exchange) => {
    // P1-02：原始包下载按同一可见性裁决（与 download/install 同口径，不可见按不存在处理）
    const skill = requireVisible(ctx.skillHub.detail(exchange.params['id']!), exchange)
    const info = caller(exchange)
    const pkgVersion = exchange.query.get('version') ?? skill.currentVersion
    const pkg = ctx.skillHub.packageOf(skill.id, pkgVersion)
    // 使用留痕（2026-11-02）：skill.zip 包获取此前零留痕——补下载流水登记（与 download 同口径，
    // 供热力/授权判定消费）+ 审计（成员经 actorId 关联）
    ctx.skillHub.recordPackageFetch(skill.id, pkgVersion, { id: info.userId ?? info.principalId, name: info.name }, { subjectType: fetchSubjectOf(info) })
    changeLog(exchange, 'skill.package.fetch', 'skill', skill.id, skill.name, `v${pkgVersion} · by=${info.name} · ${pkg.buffer.length}B`)
    // 中文 slug 文件名：ASCII 回退 + RFC 5987 UTF-8 形式（非 Latin1 字符直接进头会损坏响应）
    exchange.res.writeHead(200, {
      'content-type': 'application/zip',
      'content-length': pkg.buffer.length,
      'content-disposition': `attachment; filename="${pkg.filename.replace(/[^\x20-\x7e"]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(pkg.filename)}`,
      'cache-control': 'no-cache',
    })
    exchange.res.end(pkg.buffer)
  })

  // -- Skill 包存储配置（local / NAS 后端） --------------------------------
  guarded('GET', '/api/skill-storage', 'skill.read', () => {
    const config = ctx.nasRegistry.getSkillStorage()
    return {
      config,
      nasOptions: ctx.nasRegistry.list({ status: 'online' }).map((nas) => ({ id: nas.id, name: nas.name, slug: nas.slug, rootPath: nas.attrs['rootPath'] })),
    }
  })

  guarded('PUT', '/api/skill-storage', 'skill.storage.write', (exchange) => {
    const input = body<{ mode?: 'local' | 'nas'; nasId?: string; basePath?: string }>(exchange)
    const config = ctx.nasRegistry.setSkillStorage(input, caller(exchange).name)
    changeLog(exchange, 'skill.storage.update', 'skill_storage', config.id, t('Skill 包存储'), `${config.mode}${config.nasId ? ` → ${config.nasId}:${config.basePath}` : ''}`)
    return config
  })
}
