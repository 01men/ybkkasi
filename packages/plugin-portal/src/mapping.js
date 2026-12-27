/**
 * 门户契约映射层（api.md v1.0「AI 数字化门户 · 数据接口对接文档」）：
 * 平台资源 → 门户只读 JSON 的唯一映射点。
 *
 * 设计约束（门户与推送方式可能变化，本能力为外部对接、非平台核心）：
 *   - 门户字段契约变化时只改本文件（换来源/加字段），端点与事件留痕不受影响；
 *   - 全部为纯函数，空值一律回退空串（契约约定：不返回 null / 缺省字段）。
 */
import { normalizeAssetCategory, isUncategorized, DEFAULT_ASSET_CATEGORY } from "../../platform-core/src/index.js";
import { t } from "../../platform-i18n/src/index.js";
// ---- 映射辅助 ----------------------------------------------------------------
const s = (value) => (value === undefined || value === null ? '' : String(value));
const tags = (value) => (Array.isArray(value) ? value : []);
/** 应用形态 → 门户分类标签（门户按 tag 筛选；未登记发布渠道时兜底为形态标签）。 */
const APP_TYPE_LABELS = {
    web: 'Web',
    h5: 'H5',
    miniapp: '小程序',
    desktop: '桌面端',
    api: 'API',
};
/**
 * 业务域标签（B8）：资产的 category 归一到平台标准口径并翻译。「其他」「未标注」不算有区分度的
 * 业务域（前者混了无法归类的资产，后者是没填），返回空串让调用方回落到下一优先级。
 */
export function domainLabelOf(category) {
    const normalized = normalizeAssetCategory(category);
    if (normalized === DEFAULT_ASSET_CATEGORY || isUncategorized(normalized))
        return '';
    return t(normalized);
}
/**
 * 公开门户链接脱敏（安全审查 P1-03，2026-10-31）：link/entryUrl 指向回环/私网/链路本地
 * 地址或无点内部主机名时不进匿名清单——防公网访客借门户枚举内网拓扑。返回空串（契约
 * 允许缺省 link，门户侧展示为「暂无入口」），不影响其余字段。
 */
export function publicLink(value) {
    const raw = s(value).trim();
    if (!raw)
        return '';
    let parsed;
    try {
        parsed = new URL(raw);
    }
    catch {
        return '';
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
        return '';
    const host = parsed.hostname.toLowerCase();
    if (host === 'localhost' || host === '::1' || host.endsWith('.local') || host.endsWith('.internal')
        || host.endsWith('.lan') || !host.includes('.'))
        return '';
    if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
        || /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
        || /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)
        || /^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(host)
        || host === '0.0.0.0')
        return '';
    return raw;
}
/** 卡片主题色调板（契约要求 #RRGGBB；平台无该属性，按 id 稳定散列取色，同应用恒定）。 */
const ACCENTS = ['#00AECC', '#7C3AED', '#059669', '#D97706', '#DB2777', '#0891B2', '#6366F1', '#F97316'];
export function accentFor(id) {
    let hash = 0;
    for (const ch of id)
        hash = (hash * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
    return ACCENTS[hash % ACCENTS.length];
}
/** 生命周期历史中最近一次进入 online 的日期（YYYY-MM-DD）；从未上线返回空串（契约：「未上线」）。 */
export function lastOnlineDate(entity) {
    const at = (entity.lifecycleHistory ?? []).filter((entry) => entry.to === 'online').at(-1)?.at ?? '';
    return /^\d{4}-\d{2}-\d{2}/.test(at) ? at.slice(0, 10) : '';
}
// ---- 端点映射 ----------------------------------------------------------------
/**
 * 已上线 AI 应用 → 门户 /apps。
 * 「上线」即门户可见：应用经 L4 审批上线后，status=online 才进入清单（未上线不出门户）。
 */
export function mapApps(entities, mctx) {
    return entities
        .filter((app) => app.status === 'online')
        .filter((app) => !mctx.hideConfidential || app.attrs['dataClass'] !== 'confidential')
        .map((app) => {
        const typeLabel = APP_TYPE_LABELS[s(app.attrs['appType'])];
        // B8：tag 取「业务域 > 发布渠道 > 形态」——此前渠道优先（绝大多数应用只登记一个渠道），
        // 门户按 tag 筛选出来全是同一种，区分度低；业务域是平台各资产板块的统一分类口径
        const tag = domainLabelOf(app.attrs['category'])
            || s(tags(app.attrs['channels'])[0])
            || (typeLabel !== undefined ? t(typeLabel) : '')
            || s(app.attrs['appType']);
        return {
            id: app.id,
            tag,
            name: app.name,
            desc: s(app.attrs['description']),
            dept: mctx.deptName(app.orgId),
            version: s(app.attrs['publishVersion']),
            accent: accentFor(app.id),
            link: publicLink(app.attrs['url']),
            launchDate: lastOnlineDate(app),
        };
    });
}
/** 已上线 Agent → 门户 /employees（数字员工）。 */
export function mapEmployees(entities, mctx) {
    return entities
        .filter((agent) => agent.status === 'online')
        .filter((agent) => !mctx.hideConfidential || agent.attrs['dataClass'] !== 'confidential')
        .map((agent) => {
        const skillNames = tags(agent.attrs['skills']).map((id) => mctx.skillName(s(id))).filter(Boolean);
        return {
            id: agent.id,
            name: agent.name,
            role: s(agent.attrs['description']),
            avatar: s(agent.attrs['avatar']) || '🤖',
            skills: (skillNames.length > 0 ? skillNames : tags(agent.attrs['tags']).map(s)).join(','),
            dept: mctx.deptName(agent.orgId),
            link: publicLink(agent.attrs['entryUrl']),
            launchDate: lastOnlineDate(agent),
        };
    });
}
/**
 * 已上架 Skill → 门户 /skills（launchDate 取最近一次版本上架时间）。
 * A3（2026-12-01）：门户是对外/匿名面，只公开 visibility='all' 的已上架项——此前只判 status，
 * 'orgs' / 'groups' 的 Skill 在门户可见（含部门名与作者）且登录即可取包。
 */
export function mapSkills(skills, mctx) {
    return skills
        .filter((skill) => skill.status === 'published' && (skill.visibility ?? 'all') === 'all')
        .map((skill) => {
        const publishedAt = skill.versions
            .filter((version) => version.status === 'published' && version.publishedAt)
            .map((version) => String(version.publishedAt))
            .sort()
            .at(-1) ?? '';
        const domain = domainLabelOf(skill.category);
        return {
            id: skill.id,
            name: skill.name,
            // B8：tag 只放真正的标签（不再回落取分类原值——遗留分类名/空值会直接漏到门户）；业务域单独出 domain
            tag: s(skill.tags[0]),
            domain,
            desc: s(skill.summary) || s(skill.description),
            dept: mctx.deptName(skill.orgId) || s(skill.authorName),
            version: s(skill.currentVersion),
            // 已上架技能包的公开下载端点（门户登录后可下载，平台侧登记下载计量）
            downloadUrl: mctx.skillDownloadUrl(s(skill.id)),
            launchDate: /^\d{4}-\d{2}-\d{2}/.test(publishedAt) ? publishedAt.slice(0, 10) : '',
        };
    });
}
/** 首页统计 4 卡（契约：value 必须为字符串，门户按数组顺序渲染 4 个指标卡）。 */
export function mapStats(counts) {
    return [
        { value: String(counts.apps), unit: '+', label: t('已上线AI应用') },
        { value: String(counts.employees), unit: '+', label: t('数字员工') },
        { value: String(counts.skills), unit: '+', label: t('上架技能') },
        { value: String(counts.mcp), unit: '+', label: t('在线MCP服务') },
    ];
}
/** /solutions：平台暂无对应数据源，返回空数组（契约 §5：门户自动降级展示内置样板）。 */
export function emptySolutions() {
    return [];
}
/** /tools：同上（数据源明确后再在 mapping.ts 补一个 map 函数即可）。 */
export function emptyTools() {
    return [];
}
