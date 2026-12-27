import { defineTool } from "../../platform-core/src/index.js";
import { t as translate } from "../../platform-i18n/src/index.js";
import { ASSET_TYPES } from "./asset-scope.js";
export const name = 'resource-scope-tools';
export const inject = ['tools', 'assetScope', 'resourceCore'];
const TYPE_LABELS = { skill: 'Skill', mcp: 'MCP 服务', nas: 'NAS 存储', agent: 'Agent', app: 'AI 应用' };
/** 调用方身份（fail-closed）：入口未注入令牌身份即拒绝，禁止降级到共享身份。 */
const actorOf = (principal) => {
    if (!principal)
        throw new Error(translate('工具执行缺少身份上下文（fail-closed）'));
    return principal;
};
const assetTypeParam = {
    type: 'string',
    enum: [...ASSET_TYPES],
    required: true,
    description: `资产类型：${ASSET_TYPES.map((type) => `${type}=${TYPE_LABELS[type]}`).join('、')}`,
};
/** 资产类型须已接入底座（未接入的类型按不存在处理，不猜测各域结构）。 */
function requireType(ctx, type) {
    if (!ctx.assetScope.adapterOf(type))
        throw new Error(translate('{type} 类资产暂未接入资产归属底座', { type: TYPE_LABELS[type] ?? type }));
    return type;
}
export function apply(ctx) {
    const t = ctx.tools;
    t.register(defineTool({
        name: 'my_assets',
        description: '盘点本人可用的资产，按来源归因：owner=本人负责的；org=归属组织落在本人部门范围内（上级部门共享下来的）；grant=被单独授权的；public / admin 默认只计数（details=true 列全）。用于回答「我有哪些资产、分别为什么可用」。',
        permission: 'asset.self',
        parameters: {
            type: { type: 'string', enum: [...ASSET_TYPES], description: '只看某一类资产；缺省全部已接入类型' },
            details: { type: 'boolean', description: '是否列出 public / admin 两桶的明细（可能很多）；缺省只计数' },
        },
        output: { type: 'object', additionalProperties: true },
        async execute(args, exec) {
            const actor = actorOf(exec.principal);
            const mine = ctx.assetScope.mine(actor, {
                ...(args.type ? { type: requireType(ctx, String(args.type)) } : {}),
                ...(args.details === true ? { details: true } : {}),
            });
            const brief = (asset) => ({
                type: asset.type, id: asset.id, name: asset.name, status: asset.status,
                ...(asset.orgId ? { orgId: asset.orgId } : {}), ...(asset.summary ? { summary: asset.summary } : {}),
            });
            return {
                owner: mine.owner.map(brief), org: mine.org.map(brief), grant: mine.grant.map(brief),
                public: { count: mine.public.count, ...(args.details === true ? { items: mine.public.items.map(brief) } : {}) },
                admin: { count: mine.admin.count, ...(args.details === true ? { items: mine.admin.items.map(brief) } : {}) },
            };
        },
    }));
    t.register(defineTool({
        name: 'asset_detail',
        description: '查看某个资产对当前调用者的可用性与归因（负责人 / 全员可见 / 归属组织 / 单独授权 / 管理员），并返回裁决编号。负责人或管理员同时看到授权明细与归属。',
        permission: 'asset.self',
        parameters: {
            assetType: assetTypeParam,
            assetId: { type: 'string', required: true, description: '资产 ID' },
        },
        output: { type: 'object', additionalProperties: true },
        async execute(args, exec) {
            const actor = actorOf(exec.principal);
            const type = requireType(ctx, String(args.assetType));
            const id = String(args.assetId);
            const asset = ctx.assetScope.describe(type, id);
            if (!asset)
                throw new Error(translate('资产不存在：{type}:{id}', { type: TYPE_LABELS[type], id }));
            const verdict = ctx.assetScope.access(type, id, actor);
            if (!verdict.allowed) {
                ctx.assetScope.recordDenied(type, id, actor, verdict);
                return { asset: { type, id: asset.id, name: asset.name, status: asset.status }, ...verdict, note: translate('当前调用者对该资产不可用（按不存在处理）') };
            }
            const manager = ctx.assetScope.isManager(type, id, actor);
            return {
                asset: { ...asset, ...(manager ? { ownerId: asset.ownerId } : {}) },
                ...verdict,
                ...(manager ? { grants: ctx.assetScope.grantsFor(type, id) } : {}),
            };
        },
    }));
    t.register(defineTool({
        name: 'asset_grant',
        description: '把本人负责的（或管理员有权管理的）资产单独授权给某个部门或某位成员。部门授权含下级；同一对象重复授权幂等。授权对象须在册 / 在职。',
        permission: 'asset.self',
        parameters: {
            assetType: assetTypeParam,
            assetId: { type: 'string', required: true, description: '资产 ID' },
            subjectType: { type: 'string', enum: ['user', 'org'], required: true, description: '授权对象：user=成员，org=部门（含下级）' },
            subjectId: { type: 'string', required: true, description: '成员用户 ID 或部门（组织）ID' },
            reason: { type: 'string', description: '授权原因（留痕）' },
        },
        output: { type: 'object', additionalProperties: true },
        async execute(args, exec) {
            const actor = actorOf(exec.principal);
            const type = requireType(ctx, String(args.assetType));
            const result = ctx.assetScope.grant(type, String(args.assetId), { type: args.subjectType === 'org' ? 'org' : 'user', id: String(args.subjectId) }, actor, args.reason !== undefined ? String(args.reason) : undefined);
            return { grant: { id: result.grant.id, assetType: result.grant.assetType, assetId: result.grant.assetId, subjectType: result.grant.subjectType, subjectId: result.grant.subjectId, grantedAt: result.grant.grantedAt }, deduped: result.deduped };
        },
    }));
    t.register(defineTool({
        name: 'asset_revoke',
        description: '撤销一条资产授权记录（仅资产负责人或管理员）。授权明细可经 asset_detail 查看。',
        permission: 'asset.self',
        parameters: {
            grantId: { type: 'string', required: true, description: '授权记录 ID（agt_…）' },
        },
        output: { type: 'object', additionalProperties: true },
        async execute(args, exec) {
            const actor = actorOf(exec.principal);
            const record = ctx.assetScope.revoke(String(args.grantId), actor);
            return { revoked: true, grantId: record.id, assetType: record.assetType, assetId: record.assetId, subjectType: record.subjectType, subjectId: record.subjectId };
        },
    }));
    t.register(defineTool({
        name: 'asset_update',
        description: '变更资产归属组织（负责人只能改到本人所属部门或平台直属，管理员不限），或由管理员指定负责人（ownerId）。归属决定「向下共享」的范围：上级部门看到自己部门及祖先部门指定的资产；没有负责人的存量资产不按部门放开，需管理员先指定负责人。',
        permission: 'asset.self',
        parameters: {
            assetType: assetTypeParam,
            assetId: { type: 'string', required: true, description: '资产 ID' },
            orgId: { type: 'string', description: '新的归属组织 ID' },
            ownerId: { type: 'string', description: '新的负责人用户 ID（仅管理员可指定）' },
        },
        output: { type: 'object', additionalProperties: true },
        async execute(args, exec) {
            const actor = actorOf(exec.principal);
            const type = requireType(ctx, String(args.assetType));
            const id = String(args.assetId);
            let updated = ctx.assetScope.describe(type, id);
            if (!updated)
                throw new Error(translate('资产不存在：{type}:{id}', { type: TYPE_LABELS[type], id }));
            if (args.orgId !== undefined)
                updated = ctx.assetScope.setOrg(type, id, String(args.orgId), actor);
            if (args.ownerId !== undefined)
                updated = ctx.assetScope.assignOwner(type, id, String(args.ownerId), actor);
            if (args.orgId === undefined && args.ownerId === undefined)
                throw new Error(translate('至少提供 orgId（归属组织）或 ownerId（负责人）之一'));
            return { type: updated.type, id: updated.id, name: updated.name, orgId: updated.orgId, ownerId: updated.ownerId };
        },
    }));
    t.register(defineTool({
        name: 'asset_offline',
        description: '下线 / 弃用本人负责的（或管理员有权管理的）资产。各域语义不同：Skill 为弃用并触发存量引用告警；Agent / 应用 / MCP 服务为发起下线审批（L4，审批通过后执行）；NAS 为归档。必须给出 reason。',
        permission: 'asset.self',
        parameters: {
            assetType: assetTypeParam,
            assetId: { type: 'string', required: true, description: '资产 ID' },
            reason: { type: 'string', required: true, description: '下线 / 弃用原因' },
        },
        output: { type: 'object', additionalProperties: true },
        async execute(args, exec) {
            const actor = actorOf(exec.principal);
            const type = requireType(ctx, String(args.assetType));
            const reason = String(args.reason ?? '').trim();
            if (!reason)
                throw new Error(translate('下线必须填写原因（护栏要求）'));
            return ctx.assetScope.offline(type, String(args.assetId), actor, reason);
        },
    }));
}
