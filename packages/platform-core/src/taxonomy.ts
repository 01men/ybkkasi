/**
 * 平台资产统一业务分类（2026-10-28 各资产板块对齐）。
 *
 * Skill 市场 / Agent 本体 / AI 应用 / MCP 服务 / A2A 协作目录共用同一套业务域分类，
 * 让业务成员按「我在哪个部门、要解决哪类问题」检索资产，而不是按技术形态。
 * 口径固定为 11 项：财务 / 行政 / 人事 / 销售 / 运营 / 战略 / 生产 / 研发 / 质量 / 制造 / 其他。
 *
 * 遗留分类（旧 Skill 市场的「办公提效/研发效能/…」、外部导入的「人力资源/合作方·…」等）
 * 经 LEGACY_CATEGORY_MAP 对齐到标准项；对齐时原分类值由调用方写入 legacyTags 留痕，不丢信息。
 *
 * 单一事实源（B7，2026-12-01）：本表是唯一出处。迁移脚本 scripts/align-asset-categories.mjs 直接
 * import 本文件（Node 原生 strip-types），不再内联复制；前端 taxonomy.js 运行在浏览器无法 import，
 * 是唯一允许的副本，由 selftest 逐项比对防漂移。
 */

export const ASSET_CATEGORIES = ['财务', '行政', '人事', '销售', '运营', '战略', '生产', '研发', '质量', '制造', '其他'] as const

export type AssetCategory = (typeof ASSET_CATEGORIES)[number]

/** 有分类意图但无法归类（未知自定义值、「合作方·…」前缀）时的兜底分类。 */
export const DEFAULT_ASSET_CATEGORY: AssetCategory = '其他'

/**
 * 未标注（B7）：完全没给分类时的归一结果。与「其他」区分开——此前空值与未知值一律落「其他」，
 * 「其他」里混进了大量根本没标注的资产，按分类盘点时失真。
 * 是合法的落库值（再次归一保持原样，不会漂成「其他」），但不是标准类目：筛选项只在数据里
 * 存在未标注资产时才出现（见 withLegacyCategories）。
 */
export const UNCATEGORIZED_LABEL = '未标注'

/** 归一结果：标准类目，或「未标注」。 */
export type NormalizedCategory = AssetCategory | typeof UNCATEGORIZED_LABEL

/**
 * 遗留分类 → 标准分类对齐表。键为历史上出现过的分类原值（精确匹配，去首尾空白）；
 * 「合作方·xxx」等带前缀的伙伴分类按前缀规则统一落「其他」（见 normalizeAssetCategory）。
 */
export const LEGACY_CATEGORY_MAP: Readonly<Record<string, AssetCategory>> = {
  // 旧 Skill 市场内置分类
  '办公提效': '行政',
  '研发效能': '研发',
  '客户服务': '销售',
  '数据分析': '运营',
  '人事行政': '人事',
  '市场情报': '销售',
  '法务合规': '行政',
  '通用': '其他',
  // 外部 Skill 目录导入分类
  '人力资源': '人事',
  'HR': '人事',
  '组织建设': '人事',
  '法务': '行政',
  '合规': '行政',
  '效率': '行政',
  '办公': '行政',
  '市场': '销售',
  '营销': '销售',
  '客户支持': '销售',
  '客服': '销售',
  '数据': '运营',
  '经营分析': '运营',
  '产品管理': '研发',
  '产品': '研发',
  '设计': '研发',
  '工程': '研发',
  '技术': '研发',
  '生物研究': '研发',
  '科研': '研发',
  '质检': '质量',
  '品控': '质量',
  '供应链': '生产',
  '采购': '生产',
  '企业检索': '其他',
  '插件管理': '其他',
  'PDF 工具': '其他',
  '小微企业': '其他',
  '会计': '财务',
  '税务': '财务',
}

/** 是否标准分类值。 */
export function isAssetCategory(value: unknown): value is AssetCategory {
  return typeof value === 'string' && (ASSET_CATEGORIES as readonly string[]).includes(value)
}

/** 是否「未标注」。 */
export function isUncategorized(value: unknown): boolean {
  return typeof value === 'string' && value.trim() === UNCATEGORIZED_LABEL
}

/** 是否合法的落库分类值（标准类目或「未标注」）。 */
export function isSettledCategory(value: unknown): value is NormalizedCategory {
  return isAssetCategory(value) || isUncategorized(value)
}

/**
 * 把任意分类输入对齐到标准分类：空值 →「未标注」；「未标注」原样；标准值原样；遗留值查表；
 * 「合作方·…」与其余未知自定义值 →「其他」。
 */
export function normalizeAssetCategory(value: unknown): NormalizedCategory {
  const text = String(value ?? '').trim()
  if (!text) return UNCATEGORIZED_LABEL
  if (isSettledCategory(text)) return text
  if (LEGACY_CATEGORY_MAP[text]) return LEGACY_CATEGORY_MAP[text]!
  return DEFAULT_ASSET_CATEGORY
}

/** 是否遗留分类名（对齐表的键）——迁移脚本据此把混进 tags 的旧分类名挪到 legacyTags。 */
export function isLegacyCategoryLabel(value: unknown): boolean {
  const text = String(value ?? '').trim()
  return text !== '' && !isSettledCategory(text) && Object.hasOwn(LEGACY_CATEGORY_MAP, text)
}

/**
 * 分类对齐（写入侧）：返回对齐后的分类、原样的标签，以及需要留痕的原分类值。
 * B6（2026-12-01）：非标准原值不再塞回 tags——此前对齐时把「办公提效」这类旧分类名当作标签写进
 * tags，标签区混入分类名、搜索标签会命中分类别名；现改由调用方写入 legacyTags 字段留痕。
 * 原值为空或已是合法落库值时 legacy 为 undefined。
 */
export function alignAssetCategory(value: unknown, tags: readonly string[] = []): { category: NormalizedCategory; tags: string[]; legacy?: string } {
  const original = String(value ?? '').trim()
  const category = normalizeAssetCategory(original)
  return {
    category,
    tags: [...tags],
    ...(original && !isSettledCategory(original) ? { legacy: original } : {}),
  }
}

/** 筛选条：标准类目在前；数据里存在未标注资产时附「未标注」；其后是仍存在的遗留值（旧记录迁移前可筛）。 */
export function withLegacyCategories(found: Iterable<unknown>): string[] {
  let hasUncategorized = false
  const extras: string[] = []
  for (const item of found) {
    const text = String(item ?? '').trim()
    if (!text || isAssetCategory(text) || extras.includes(text)) continue
    if (isUncategorized(text)) hasUncategorized = true
    else extras.push(text)
  }
  return [...ASSET_CATEGORIES, ...(hasUncategorized ? [UNCATEGORIZED_LABEL] : []), ...extras]
}
