/**
 * 平台资产统一业务分类（各资产板块共用口径）。
 * 与后端 platform-core/src/taxonomy.ts 的 ASSET_CATEGORIES 保持同序同值（selftest 逐项比对防漂移）；
 * 遗留分类（办公提效/研发效能…）由后端对齐迁移，前端只认标准 11 项。
 * 浏览器无法 import TypeScript，本文件是后端词表唯一允许的副本。
 */
export const ASSET_CATEGORIES = ['财务', '行政', '人事', '销售', '运营', '战略', '生产', '研发', '质量', '制造', '其他']

/** 有分类意图但无法归类时的兜底值。 */
export const DEFAULT_ASSET_CATEGORY = '其他'

/** 未标注（B7）：完全没给分类时的归一值，与「其他」区分开——不混进按分类的盘点。 */
export const UNCATEGORIZED_LABEL = '未标注'

export function isUncategorized(value) {
  return String(value ?? '').trim() === UNCATEGORIZED_LABEL
}

/** 分类下拉的当前选中值：标准值 /「未标注」原样，其余（存量遗留值）回落「其他」。 */
export function categorySelectValue(current) {
  const value = String(current ?? '').trim()
  return ASSET_CATEGORIES.includes(value) || isUncategorized(value) ? value : DEFAULT_ASSET_CATEGORY
}

/**
 * 分类下拉的选项：「未标注」在首位作新建默认（不预设业务分类），其后是标准 11 项。
 * label 经调用方传入的翻译函数（各页面用 rqI18n.t）。
 */
export function categorySelectOptions(t = (text) => text) {
  return [{ value: UNCATEGORIZED_LABEL, label: t(UNCATEGORIZED_LABEL) }, ...ASSET_CATEGORIES.map((c) => ({ value: c, label: t(c) }))]
}

/**
 * 资产记录的生效分类（后端 normalizeAssetCategory 的镜像，遗留对齐表不复制到前端）：
 * 标准值 /「未标注」原样；缺失或空白 →「未标注」；其余非标准值 →「其他」。
 */
export function assetCategory(attrs) {
  const value = String(attrs?.['category'] ?? '').trim()
  if (ASSET_CATEGORIES.includes(value)) return value
  if (isUncategorized(value)) return value
  return value ? DEFAULT_ASSET_CATEGORY : UNCATEGORIZED_LABEL
}
