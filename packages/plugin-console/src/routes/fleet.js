import { t } from "../../../platform-i18n/src/index.js";
import { AssetUsageError, prepareAssetUsageReport } from "../../../plugin-usage/src/asset-reports.js";
export function registerFleetRoutes(ctx, deps) {
    const { guarded, body, changeLog, caller } = deps;
    guarded('GET', '/api/fleet/ledger', 'usage.read', (exchange) => {
        const typeFilter = exchange.query.get('type') ?? '';
        const search = (exchange.query.get('search') ?? '').trim().toLowerCase();
        // -- usage 聚合（真实计量事件；窗口 30 天，趋势 14 天） --------------------
        const now = new Date();
        const from30 = new Date(now.getTime() - 30 * 86_400_000).toISOString();
        const from14 = new Date(now.getTime() - 14 * 86_400_000).toISOString();
        const byResource = new Map(ctx.usage.usageReport(from30).byResource.map((row) => [row.resource, row]));
        const usageReportsByAsset = ctx.usage.assetUsageReportCounts(from30);
        const axis14 = [];
        for (let i = 13; i >= 0; i--)
            axis14.push(new Date(now.getTime() - i * 86_400_000).toISOString().slice(0, 10));
        const trendOfDay = new Map();
        for (const row of ctx.usage.callsTrend(from14)) {
            const perDay = trendOfDay.get(row.resource) ?? new Map();
            perDay.set(row.day, (perDay.get(row.day) ?? 0) + row.calls);
            trendOfDay.set(row.resource, perDay);
        }
        const usageOf = (resource) => {
            const row = byResource.get(resource);
            const perDay = trendOfDay.get(resource);
            return {
                calls30d: row?.calls ?? 0,
                tokens30d: row?.tokens ?? 0,
                cost30d: row?.cost_cents ?? 0,
                usageReports30d: usageReportsByAsset.get(resource) ?? 0,
                trend: axis14.map((day) => perDay?.get(day) ?? 0),
            };
        };
        // -- 展示名解析 -----------------------------------------------------------
        const orgName = (orgId) => ctx.iam.orgs().get(orgId)?.name ?? orgId;
        const userDisplayName = (userId) => {
            if (!userId)
                return '';
            return ctx.iam.users().get(userId)?.displayName ?? userId;
        };
        /** app/agent 最近一日运营提报 DAU（无提报返回 undefined——前端空态，不造数）。 */
        const lastDau = (rows) => {
            const withDau = rows.filter((row) => row.dau !== undefined && row.dau !== null).sort((a, b) => b.date.localeCompare(a.date));
            const value = withDau[0]?.dau;
            return typeof value === 'number' ? value : undefined;
        };
        const items = [];
        // -- MCP 服务（mcpRegistry：探活/熔断 + 灰度 + 版本） ------------------------
        for (const service of ctx.mcpRegistry.services().all()) {
            const health = service.status === 'offline'
                ? 'offline'
                : service.health.breakerOpen || service.health.status === 'down' ? 'critical'
                    : service.health.status === 'degraded' ? 'warning'
                        : 'healthy'; // unknown/healthy：无探活数据默认 healthy
            items.push({
                id: service.id,
                type: 'mcp',
                key: `mcp:${service.slug}`,
                name: service.name,
                org: orgName(service.orgId),
                owner: service.owner,
                health,
                lifecycle: ['draft', 'verifying'].includes(service.status) ? 'draft'
                    : service.status === 'offline' ? 'offline'
                        : 'online', // online/gray/unhealthy 均为已部署在线态
                ...(service.grayPercent < 100 ? { grayPercent: service.grayPercent } : {}),
                ...usageOf(`mcp:${service.slug}`),
                version: service.currentVersion,
                desc: service.description,
            });
        }
        // -- Agent 本体（resourceCore + agentRegistry：冻结态→critical；自治级别 A0-A3） --
        for (const agent of ctx.resourceCore.list('agent')) {
            const frozen = Boolean(agent.attrs['frozenAt']);
            const health = ['offline', 'archived'].includes(agent.status) ? 'offline'
                : frozen ? 'critical'
                    : 'healthy'; // Agent 无探活通道：运行态默认 healthy
            const autonomy = agent.attrs['autonomy'];
            const agentDau = lastDau(ctx.agentRegistry.usage().find((row) => row.agentId === agent.id));
            items.push({
                id: agent.id,
                type: 'agent',
                key: `agent:${agent.id}`,
                name: agent.name,
                org: orgName(agent.orgId),
                owner: userDisplayName(agent.ownerId) || agent.ownerId,
                health,
                lifecycle: agent.status === 'draft' ? 'draft'
                    : ['offline', 'archived'].includes(agent.status) ? agent.status
                        : 'online', // trial（试运行）按在线口径
                ...usageOf(`agent:${agent.id}`),
                ...(agentDau !== undefined ? { dau: agentDau } : {}),
                ...(typeof autonomy === 'string' ? { autonomy } : {}),
                desc: String(agent.attrs['description'] ?? ''),
            });
        }
        // -- AI 应用（resourceCore + appRegistry：DAU 提报 + 发布版本） ----------------
        for (const app of ctx.resourceCore.list('app')) {
            const health = ['offline', 'archived'].includes(app.status) ? 'offline' : 'healthy';
            const publishVersion = app.attrs['publishVersion'];
            const dau = lastDau(ctx.appRegistry.usage().find((row) => row.appId === app.id));
            items.push({
                id: app.id,
                type: 'app',
                key: `app:${app.slug}`,
                name: app.name,
                org: orgName(app.orgId),
                owner: userDisplayName(app.ownerId) || app.ownerId,
                health,
                lifecycle: app.status === 'draft' ? 'draft'
                    : ['offline', 'archived'].includes(app.status) ? app.status
                        : 'online',
                ...usageOf(`app:${app.slug}`),
                ...(dau !== undefined ? { dau } : {}),
                ...(typeof publishVersion === 'string' ? { version: publishVersion } : {}),
                desc: String(app.attrs['description'] ?? ''),
            });
        }
        // -- Skill（skillHub：市场状态 + 风险已由既有 /api/skills 承载；此处补统一台账面） --
        for (const skill of ctx.skillHub.skills().all()) {
            const health = ['offline', 'deprecated', 'rejected'].includes(skill.status) ? 'offline' : 'healthy';
            items.push({
                id: skill.id,
                type: 'skill',
                key: `skill:${skill.id}`, // skill 计量 resource 用 ID（slug 含非 ASCII，见 plugin-skillhub meterSkillUsage 注释）
                name: skill.name,
                org: orgName(skill.orgId),
                owner: skill.authorName,
                health,
                lifecycle: ['published'].includes(skill.status) ? 'online'
                    : ['pending_approval', 'scanning', 'rejected'].includes(skill.status) ? 'draft'
                        : skill.status === 'deprecated' ? 'deprecated'
                            : skill.status === 'offline' ? 'offline'
                                : 'online',
                ...usageOf(`skill:${skill.id}`),
                version: skill.currentVersion,
                desc: skill.summary,
            });
        }
        // -- 模型路由（modelGateway：offline/无 endpoint 诚实降级） -------------------
        for (const model of ctx.modelGateway.models().all()) {
            const health = model.status === 'offline' ? 'offline'
                : model.endpoint.trim() === '' ? 'critical' // online 但未配置 endpoint：登记了却不可调用
                    : 'healthy';
            items.push({
                id: model.id,
                type: 'model',
                key: `model:${model.slug}`,
                name: model.displayName,
                org: t('平台自营'),
                owner: model.provider,
                health,
                lifecycle: model.status === 'offline' ? 'offline' : 'online',
                ...usageOf(`model:${model.slug}`),
                desc: t('提供方 {provider}{suffix}', { provider: model.provider, suffix: model.dataClassLimit ? t(' · 数据分级上限 {limit}', { limit: model.dataClassLimit }) : '' }),
            });
        }
        // -- NAS 存储（nasRegistry：网关探活状态） -----------------------------------
        for (const nas of ctx.nasRegistry.list()) {
            const probe = ctx.nasRegistry.healthOf(nas.id);
            const health = ['offline', 'archived'].includes(nas.status) ? 'offline'
                : probe.status === 'down' ? 'critical'
                    : probe.status === 'degraded' ? 'warning'
                        : 'healthy'; // unknown（未探活草稿）默认 healthy
            items.push({
                id: nas.id,
                type: 'nas',
                key: `nas:${nas.id}`,
                name: nas.name,
                org: orgName(nas.orgId),
                owner: userDisplayName(nas.ownerId) || nas.ownerId,
                health,
                lifecycle: nas.status === 'draft' ? 'draft'
                    : ['offline', 'archived'].includes(nas.status) ? nas.status
                        : 'online',
                ...usageOf(`nas:${nas.id}`),
                desc: String(nas.attrs['description'] ?? ''),
            });
        }
        // -- 过滤（type 精确 + search 模糊：名称/资源键/组织/负责人）与排序 ------------
        const filtered = items.filter((item) => {
            if (typeFilter && item.type !== typeFilter)
                return false;
            if (search && !`${item.name}${item.key}${item.org}${item.owner}`.toLowerCase().includes(search))
                return false;
            return true;
        }).sort((a, b) => b.cost30d - a.cost30d || b.calls30d - a.calls30d || a.name.localeCompare(b.name));
        const byType = {};
        for (const item of items) {
            const bucket = byType[item.type] ?? { total: 0, online: 0, unhealthy: 0 };
            bucket.total++;
            if (item.lifecycle === 'online' || item.lifecycle === 'deprecated')
                bucket.online++;
            if (item.health === 'critical' || item.health === 'warning' || item.health === 'offline')
                bucket.unhealthy++;
            byType[item.type] = bucket;
        }
        return {
            total: filtered.length,
            summary: {
                byType,
                calls30d: filtered.reduce((sum, item) => sum + item.calls30d, 0),
                tokens30d: filtered.reduce((sum, item) => sum + item.tokens30d, 0),
                cost30d: filtered.reduce((sum, item) => sum + item.cost30d, 0),
            },
            trendAxis: axis14,
            items: filtered,
        };
    });
    // -- 资产使用凭证（2026-10-31）：Agent 使用 skill/MCP 后主动提报的使用事实 ----------------
    // 提报授权闭环与字段口径见 plugin-usage asset-reports.ts（REST 与 MCP 工具 asset_usage_report
    // 共用编排）；权限复用 usage.write（Agent 注册默认 scope 已含，存量免换证），查询 usage.read。
    guarded('POST', '/api/assets/usage-reports', 'usage.write', (exchange) => {
        const input = body(exchange);
        try {
            const prepared = prepareAssetUsageReport(ctx, input, caller(exchange));
            const { report, deduped } = ctx.usage.submitAssetUsageReport(prepared);
            if (!deduped)
                changeLog(exchange, 'asset.usage.report', report.assetType, report.assetKey, report.assetName, `action=${report.action} outcome=${report.outcome} occurredAt=${report.occurredAt}${report.taskId ? ` taskId=${report.taskId}` : ''}`);
            return { report, deduped };
        }
        catch (error) {
            if (error instanceof AssetUsageError) {
                exchange.fail(error.status, error.code, error.message);
                return;
            }
            throw error;
        }
    });
    guarded('GET', '/api/assets/usage-reports', 'usage.read', (exchange) => {
        const query = exchange.query;
        const rows = ctx.usage.assetUsageReports({
            ...(query.get('assetType') ? { assetType: query.get('assetType') } : {}),
            ...(query.get('assetKey') ? { assetKey: query.get('assetKey') } : {}),
            ...(query.get('agentId') ? { agentId: query.get('agentId') } : {}),
            ...(query.get('from') ? { from: query.get('from') } : {}),
            ...(query.get('to') ? { to: query.get('to') } : {}),
            ...(query.get('limit') ? { limit: Number(query.get('limit')) } : {}),
        });
        return { total: rows.length, items: rows };
    });
}
