#!/usr/bin/env node
/**
 * 资产分类对齐迁移（2026-10-28 各资产板块标签分类统一；2026-12-01 B6/B7 改造）：
 * 把 skill~skills.json 里的分类对齐到平台标准口径，原分类值留痕到 legacyTags。
 *
 *   - 分类归一：遗留值（办公提效/研发效能/通用/合作方·…等）→ 标准 11 项（财务/行政/…/其他）；
 *     完全没给分类的记录补「未标注」（与「其他」区分开）。
 *   - 留痕：非标准的原分类值写入 legacyTags（不再作为标签混进 tags）。
 *   - 标签清理：早先的迁移把旧分类名塞进了 tags，本次把它们挪到 legacyTags，tags 只留真正的标签。
 *   - MCP 服务：存量记录无 category 字段的补「未标注」（记录显式化，读侧不再依赖兜底）。
 *
 * 词表单一事实源（B7）：标准类目、遗留对齐表与归一函数直接 import
 * packages/platform-core/src/taxonomy.ts（Node 原生 strip-types），本脚本不再内联复制。
 *
 * 用法：npm run align:categories [-- dataDir ...]（缺省 data data-demo）
 * 幂等：已对齐的记录原样跳过；重复执行无副作用。
 *
 * 注意：只处理 JSON 集合文件。PLATFORM_STORAGE=sqlite 的部署请先停服，用
 * `node scripts/storage-export.mjs --data <dir>` 导出、迁移、再回填，或直接在 SQLite 中按同口径更新。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  ASSET_CATEGORIES, UNCATEGORIZED_LABEL,
  isSettledCategory, isLegacyCategoryLabel, normalizeAssetCategory,
} from '../packages/platform-core/src/taxonomy.ts'

function readRecords(file) {
  const payload = JSON.parse(readFileSync(file, 'utf8'))
  const records = Array.isArray(payload) ? payload : payload.items
  return Array.isArray(records) ? { payload, records } : null
}

function alignSkillsFile(file) {
  let parsed
  try {
    parsed = readRecords(file)
  } catch {
    console.log(`  跳过 ${file}（不是合法 JSON）`)
    return
  }
  if (!parsed) {
    console.log(`  跳过 ${file}（非记录数组）`)
    return
  }
  const { payload, records } = parsed
  const mappingSeen = new Map()
  let recategorized = 0
  let uncategorized = 0
  let legacyMarked = 0
  let tagsMoved = 0
  for (const record of records) {
    const original = String(record.category ?? '').trim()
    const next = normalizeAssetCategory(original)
    if (original !== next) {
      record.category = next
      if (original) {
        mappingSeen.set(original, next)
        recategorized++
      } else {
        uncategorized++
      }
    }
    // 原分类非标准 → 留痕到 legacyTags
    const legacy = new Set(Array.isArray(record.legacyTags) ? record.legacyTags : [])
    if (original && !isSettledCategory(original) && !legacy.has(original)) {
      legacy.add(original)
      legacyMarked++
    }
    // 早先迁移塞进 tags 的旧分类名 → 挪到 legacyTags
    const tags = Array.isArray(record.tags) ? record.tags : []
    const kept = tags.filter((tag) => {
      if (!isLegacyCategoryLabel(tag)) return true
      legacy.add(String(tag).trim())
      tagsMoved++
      return false
    })
    if (kept.length !== tags.length) record.tags = kept
    if (legacy.size > 0) record.legacyTags = [...legacy]
  }
  const changed = recategorized + uncategorized + legacyMarked + tagsMoved
  if (changed > 0) writeFileSync(file, JSON.stringify(payload, null, 2) + '\n')
  console.log(`  ${file}：共 ${records.length} 条 · 分类归一 ${recategorized} · 补「未标注」${uncategorized} · 留痕 legacyTags ${legacyMarked} · 标签清理 ${tagsMoved}`)
  for (const [from, to] of [...mappingSeen.entries()].sort()) console.log(`    ${from} → ${to}`)
}

const dirs = process.argv.slice(2).length ? process.argv.slice(2) : ['data', 'data-demo']
for (const dir of dirs) {
  // Skill：分类归一 + 原值留痕 legacyTags + 标签区清理
  const file = join(resolve(dir), 'skill~skills.json')
  try {
    readFileSync(file)
  } catch {
    console.log(`  跳过 ${file}（不存在）`)
    continue
  }
  alignSkillsFile(file)

  // MCP 服务：存量记录无 category 字段 → 补「未标注」（记录显式化，读侧不再依赖兜底）
  const mcpFile = join(resolve(dir), 'mcp~services.json')
  let mcp
  try {
    mcp = readRecords(mcpFile)
  } catch {
    mcp = null
  }
  if (!mcp) {
    console.log(`  跳过 ${mcpFile}（不存在或非记录数组）`)
    continue
  }
  let patched = 0
  for (const record of mcp.records) {
    const next = normalizeAssetCategory(record.category)
    if (String(record.category ?? '').trim() !== next) {
      record.category = next
      patched++
    }
  }
  if (patched > 0) writeFileSync(mcpFile, JSON.stringify(mcp.payload, null, 2) + '\n')
  console.log(`  ${mcpFile}：分类归一/补缺省 ${patched}/${mcp.records.length} 条`)
}
console.log('分类对齐迁移完成。')
