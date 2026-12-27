import { Service } from '@deepseek-ai/cordis';
import { newId, wrapPolicyDecision } from "../../platform-core/src/index.js";
import { t } from "../../platform-i18n/src/index.js";
export const ASSET_TYPES = ['skill', 'mcp', 'nas', 'agent', 'app'];
/** 授权判定被拒（调用方不是负责人也不是管理员，或授权对象不在册）。 */
export class AssetScopeDeniedError extends Error {
    code = 'ASSET_SCOPE_DENIED';
    constructor(message) {
        super(message);
    }
}
/** 资源核心实体（Agent / 应用 / NAS）→ 资产快照。 */
export function entitySnapshot(entity, type, summary) {
    return {
        id: entity.id,
        type,
        name: entity.name,
        ...(entity.ownerId ? { ownerId: entity.ownerId } : {}),
        ...(entity.orgId ? { orgId: entity.orgId } : {}),
        status: entity.status,
        ...(summary ? { summary } : {}),
    };
}
/**
 * 资产删除时联动清理授权记录（各域 purge 路径调用）。底座为可选依赖：缺席或异常都不阻断
 * 删除主流程——孤儿授权记录在 access() 里因资产不存在而恒不可达，无副作用。
 */
export function purgeAssetGrants(ctx, type, id) {
    try {
        const scope = ctx.reflect?.get('assetScope', false);
        return scope?.purgeGrants(type, id) ?? 0;
    }
    catch {
        return 0;
    }
}
// ---------------------------------------------------------------------------
// 服务
// ---------------------------------------------------------------------------
export class AssetScopeService extends Service {
    static provide = 'assetScope';
    static inject = ['opsStorage', 'platformBus', 'resourceCore'];
    adapters = new Map();
    uniqueDeclared = false;
    constructor(ctx) {
        super(ctx, 'assetScope');
    }
    grants() {
        const collection = this.ctx.opsStorage.collection('asset:grants');
        if (!this.uniqueDeclared) {
            // 引擎级唯一约束：同一资产对同一对象只允许一条授权（并发 / 竞态下也不会重复）
            collection.uniqueOn('asset_grant_unique', (record) => `${record.assetType}|${record.assetId}|${record.subjectType}|${record.subjectId}`);
            this.uniqueDeclared = true;
        }
        return collection;
    }
    iam() {
        try {
            return this.ctx.reflect?.get('iam', false);
        }
        catch {
            return undefined;
        }
    }
    audit(entry) {
        try {
            const audit = this.ctx.reflect?.get('audit', false);
            audit?.record(entry);
        }
        catch { /* 审计面缺席不阻断判定 */ }
    }
    // -- 适配器 ---------------------------------------------------------------
    registerAdapter(adapter) {
        this.adapters.set(adapter.type, adapter);
        return () => {
            if (this.adapters.get(adapter.type) === adapter)
                this.adapters.delete(adapter.type);
        };
    }
    adapterOf(type) {
        return this.adapters.get(type);
    }
    /** 已接入适配器的类型（未接入的类型在成员视角按「不存在」处理）。 */
    supportedTypes() {
        return ASSET_TYPES.filter((type) => this.adapters.has(type));
    }
    describe(type, id) {
        return this.adapterOf(type)?.describe(id);
    }
    // -- 判定 -----------------------------------------------------------------
    static isAdmin(adapter, actor) {
        return actor.permissions.includes('*') || adapter.adminPoints.some((point) => actor.permissions.includes(point));
    }
    /** 负责人：人类按用户 id；机器主体按其登记时写入的主体 id，或所绑定资源即该资产本身。 */
    isOwner(asset, actor) {
        if (actor.kind === 'human')
            return Boolean(actor.userId) && asset.ownerId === actor.userId;
        return asset.ownerId === actor.principalId || (actor.refType === asset.type && actor.refId === asset.id);
    }
    /** 负责人或该类型管理员（写操作的统一准入）。 */
    isManager(type, id, actor) {
        const adapter = this.adapterOf(type);
        const asset = adapter?.describe(id);
        if (!adapter || !asset)
            return false;
        return this.isOwner(asset, actor) || AssetScopeService.isAdmin(adapter, actor);
    }
    /**
     * 关系判定（最具体的来源在前）。没有负责人的存量资产不走归属组织与单独授权两条通道
     * （不按部门放开），只有负责人本人显式可见或管理员兜底。
     * 归属组织按向下共享判定（resourceCore.actorSharesOrg）：根组织（平台直属）只对直接成员可用。
     */
    relationOf(asset, actor, adapter) {
        if (asset.ownerId && this.isOwner(asset, actor))
            return 'owner';
        if (asset.public)
            return 'public';
        const scoped = Boolean(asset.ownerId);
        if (scoped && asset.orgId && this.ctx.resourceCore.actorSharesOrg(actor, asset.orgId))
            return 'org';
        if (scoped && actor.kind === 'human' && this.grantHit(asset, actor))
            return 'grant';
        if (AssetScopeService.isAdmin(adapter, actor))
            return 'admin';
        return undefined;
    }
    /** 单独授权命中：直接授权给本人，或授权给本人所在部门（含上级部门——部门授权含下级）。 */
    grantHit(asset, actor) {
        const grants = this.grants().find((record) => record.assetType === asset.type && record.assetId === asset.id);
        if (grants.length === 0)
            return false;
        if (!actor.userId)
            return false;
        if (grants.some((record) => record.subjectType === 'user' && record.subjectId === actor.userId))
            return true;
        const scope = new Set(this.ctx.resourceCore.actorOrgScope(actor));
        return grants.some((record) => record.subjectType === 'org' && scope.has(record.subjectId));
    }
    access(type, id, actor) {
        const adapter = this.adapterOf(type);
        const asset = adapter?.describe(id);
        if (!adapter || !asset) {
            const decision = wrapPolicyDecision(false, ['asset=missing']);
            return { allowed: false, decisionId: decision.decisionId, decisionReasons: decision.reasons };
        }
        const relation = this.relationOf(asset, actor, adapter);
        const decision = wrapPolicyDecision(relation !== undefined, relation ? [`relation=${relation}`] : ['relation=none']);
        return {
            allowed: relation !== undefined,
            ...(relation ? { relation } : {}),
            decisionId: decision.decisionId,
            decisionReasons: decision.reasons,
        };
    }
    /** 拒绝访问时的留痕（调用方在 access().allowed 为 false 时调用）。 */
    recordDenied(type, id, actor, verdict, path = '') {
        this.ctx.platformBus.emit('audit.authz.denied', {
            actorId: actor.userId ?? actor.principalId,
            actorName: actor.name,
            point: `asset.access(${type}:${id})`,
            ...(path ? { path } : {}),
            decisionId: verdict.decisionId,
            decisionReasons: verdict.decisionReasons,
        });
    }
    /**
     * 成员视角的资产归因（五桶）：owner / org / grant / public / admin。
     * public 与 admin 默认只计数（全员可见与管理员兜底的量可以很大），details=true 时列全。
     */
    mine(actor, options = {}) {
        const buckets = { owner: [], org: [], grant: [], public: { count: 0, items: [] }, admin: { count: 0, items: [] } };
        for (const type of this.supportedTypes()) {
            if (options.type && options.type !== type)
                continue;
            const adapter = this.adapters.get(type);
            for (const asset of adapter.list()) {
                const relation = this.relationOf(asset, actor, adapter);
                if (!relation)
                    continue;
                if (relation === 'public' || relation === 'admin') {
                    buckets[relation].count += 1;
                    if (options.details)
                        buckets[relation].items.push(asset);
                }
                else {
                    buckets[relation].push(asset);
                }
            }
        }
        return buckets;
    }
    // -- 授权 -----------------------------------------------------------------
    requireAsset(type, id) {
        const adapter = this.adapterOf(type);
        const asset = adapter?.describe(id);
        if (!adapter || !asset)
            throw new Error(t('资产不存在：{type}:{id}', { type, id }));
        return { adapter, asset };
    }
    assertManager(type, id, actor) {
        const found = this.requireAsset(type, id);
        if (!this.isOwner(found.asset, actor) && !AssetScopeService.isAdmin(found.adapter, actor)) {
            throw new AssetScopeDeniedError(t('仅资产负责人或管理员可执行该操作（{name}）', { name: found.asset.name }));
        }
        return found;
    }
    /** 授权对象须在册 / 在职：返回其显示名，不在册则拒绝。 */
    assertSubject(subject) {
        const iam = this.iam();
        if (subject.type === 'user') {
            const user = iam?.users().get(subject.id);
            if (!user || (user.status !== undefined && user.status !== 'active'))
                throw new Error(t('授权对象不在册或已停用：成员 {id}', { id: subject.id }));
            return user.displayName ?? subject.id;
        }
        const org = iam?.orgs().get(subject.id);
        if (!org)
            throw new Error(t('授权对象不存在：部门 {id}', { id: subject.id }));
        return org.name ?? subject.id;
    }
    grantsFor(type, id) {
        const iam = this.iam();
        return this.grants().find((record) => record.assetType === type && record.assetId === id)
            .map((record) => {
            const subjectName = record.subjectType === 'user'
                ? iam?.users().get(record.subjectId)?.displayName
                : iam?.orgs().get(record.subjectId)?.name;
            return { ...record, ...(subjectName ? { subjectName } : {}) };
        })
            .sort((a, b) => b.grantedAt.localeCompare(a.grantedAt));
    }
    /** 把资产单独授权给某部门或某成员（负责人或管理员；同一对象重复授权幂等）。 */
    grant(type, id, subject, actor, reason) {
        const { asset } = this.assertManager(type, id, actor);
        const subjectName = this.assertSubject(subject);
        const existing = this.grants().findOne((record) => record.assetType === asset.type && record.assetId === asset.id
            && record.subjectType === subject.type && record.subjectId === subject.id);
        if (existing)
            return { grant: existing, deduped: true };
        const now = new Date().toISOString();
        const grant = this.grants().insert({
            id: newId('agt'),
            assetType: asset.type,
            assetId: asset.id,
            subjectType: subject.type,
            subjectId: subject.id,
            ...(reason ? { reason } : {}),
            grantedBy: actor.userId ?? actor.principalId,
            grantedByName: actor.name,
            grantedAt: now,
        });
        this.audit({
            type: 'change', actorType: actor.kind === 'human' ? 'human' : 'machine',
            actorId: actor.userId ?? actor.principalId, actorName: actor.name,
            action: 'asset.grant.create', resourceType: asset.type, resourceId: asset.id, resourceName: asset.name, result: 'ok',
            detail: `授权给${subject.type === 'user' ? '成员' : '部门'}「${subjectName}」（${subject.id}）${reason ? `：${reason}` : ''}`,
        });
        this.ctx.platformBus.emit('asset.grant.created', { assetType: asset.type, assetId: asset.id, subjectType: subject.type, subjectId: subject.id, actorId: actor.userId ?? actor.principalId });
        return { grant, deduped: false };
    }
    revoke(grantId, actor) {
        const record = this.grants().get(grantId);
        if (!record)
            throw new Error(t('授权记录不存在：{id}', { id: grantId }));
        this.assertManager(record.assetType, record.assetId, actor);
        this.grants().remove(grantId);
        const asset = this.describe(record.assetType, record.assetId);
        this.audit({
            type: 'change', actorType: actor.kind === 'human' ? 'human' : 'machine',
            actorId: actor.userId ?? actor.principalId, actorName: actor.name,
            action: 'asset.grant.revoke', resourceType: record.assetType, resourceId: record.assetId, resourceName: asset?.name ?? record.assetId, result: 'ok',
            detail: `撤销对${record.subjectType === 'user' ? '成员' : '部门'} ${record.subjectId} 的授权`,
        });
        this.ctx.platformBus.emit('asset.grant.revoked', { assetType: record.assetType, assetId: record.assetId, subjectType: record.subjectType, subjectId: record.subjectId, actorId: actor.userId ?? actor.principalId });
        return record;
    }
    /** 资产删除时联动清理授权记录（各域 purge 路径调用）。 */
    purgeGrants(type, id) {
        let removed = 0;
        for (const record of this.grants().find((item) => item.assetType === type && item.assetId === id)) {
            if (this.grants().remove(record.id))
                removed += 1;
        }
        return removed;
    }
    // -- 归属 -----------------------------------------------------------------
    /**
     * 变更资产归属组织。负责人只能改到本人所属部门或平台直属（根组织），管理员不限。
     * 登记人主归属部门是创建时的缺省归属，本操作用于后续纠正。
     */
    setOrg(type, id, orgId, actor) {
        const { adapter, asset } = this.requireAsset(type, id);
        const iam = this.iam();
        if (!iam?.orgs().get(orgId))
            throw new Error(t('组织不存在：{id}', { id: orgId }));
        const isAdmin = AssetScopeService.isAdmin(adapter, actor);
        if (!isAdmin) {
            if (!this.isOwner(asset, actor))
                throw new AssetScopeDeniedError(t('仅资产负责人或管理员可变更归属（{name}）', { name: asset.name }));
            const allowed = new Set(this.ctx.resourceCore.actorOrgScope(actor));
            // 平台直属（根组织）对负责人恒可选
            for (const org of iam.orgs().find(() => true))
                if (!org.parentId)
                    allowed.add(org.id);
            if (!allowed.has(orgId))
                throw new AssetScopeDeniedError(t('负责人只能把资产归属改到本人所属部门或平台直属（{org} 不在范围内）', { org: orgId }));
        }
        const updated = adapter.setOrg(id, orgId, actor);
        this.audit({
            type: 'change', actorType: actor.kind === 'human' ? 'human' : 'machine',
            actorId: actor.userId ?? actor.principalId, actorName: actor.name,
            action: 'asset.org.update', resourceType: asset.type, resourceId: asset.id, resourceName: asset.name, result: 'ok',
            detail: `归属组织 ${asset.orgId ?? '（未指定）'} → ${orgId}${isAdmin ? '（管理员）' : ''}`,
        });
        this.ctx.platformBus.emit('asset.org.updated', { assetType: asset.type, assetId: asset.id, from: asset.orgId ?? '', to: orgId, actorId: actor.userId ?? actor.principalId });
        return updated;
    }
    /** 指定负责人：仅该类型管理员可执行；负责人须为在册账号。 */
    assignOwner(type, id, ownerId, actor) {
        const { adapter, asset } = this.requireAsset(type, id);
        if (!AssetScopeService.isAdmin(adapter, actor)) {
            throw new AssetScopeDeniedError(t('仅管理员可指定资产负责人（{name}）', { name: asset.name }));
        }
        if (!adapter.setOwner)
            throw new Error(t('{type} 类资产的负责人不可变更', { type: asset.type }));
        const ownerName = this.assertSubject({ type: 'user', id: ownerId });
        const updated = adapter.setOwner(id, ownerId, actor);
        this.audit({
            type: 'change', actorType: actor.kind === 'human' ? 'human' : 'machine',
            actorId: actor.userId ?? actor.principalId, actorName: actor.name,
            action: 'asset.owner.assign', resourceType: asset.type, resourceId: asset.id, resourceName: asset.name, result: 'ok',
            detail: `负责人 ${asset.ownerId ?? '（未指定）'} → ${ownerId}（${ownerName}）`,
        });
        this.ctx.platformBus.emit('asset.owner.assigned', { assetType: asset.type, assetId: asset.id, ownerId, actorId: actor.userId ?? actor.principalId });
        return updated;
    }
    /** 下线 / 弃用：负责人或管理员；各域语义由适配器定义（多为 L4 审批）。 */
    offline(type, id, actor, reason) {
        const { adapter, asset } = this.assertManager(type, id, actor);
        if (!adapter.offline)
            throw new Error(t('{type} 类资产暂不支持经此入口下线，请到对应页面操作', { type: asset.type }));
        const note = adapter.offline(id, actor, reason);
        this.audit({
            type: 'change', actorType: actor.kind === 'human' ? 'human' : 'machine',
            actorId: actor.userId ?? actor.principalId, actorName: actor.name,
            action: 'asset.offline', resourceType: asset.type, resourceId: asset.id, resourceName: asset.name, result: 'ok', detail: `${note}；原因：${reason}`,
        });
        return { note };
    }
    /**
     * 可授权对象候选（负责人 / 管理员视角）：组织取「资产归属组织子树 ∪ 本人所属部门子树 ∪ 其祖先链上的
     * 部门」（管理员全量）；成员取上述组织子树内在册账号。q 为名称 / 账号关键字过滤。
     */
    scopeOptions(actor, options = {}) {
        const iam = this.iam();
        if (!iam)
            return { orgs: [], users: [] };
        const needle = String(options.q ?? '').trim().toLowerCase();
        const allOrgs = iam.orgs().find(() => true);
        const subtree = (rootId) => (iam.orgSubtreeIds ? iam.orgSubtreeIds(rootId) : [rootId]);
        const isAdmin = !options.assetType || !options.assetId
            ? actor.permissions.includes('*')
            : (() => { const adapter = this.adapterOf(options.assetType); return adapter ? AssetScopeService.isAdmin(adapter, actor) : false; })();
        const allowedOrgs = new Set();
        if (isAdmin) {
            for (const org of allOrgs)
                allowedOrgs.add(org.id);
        }
        else {
            // 本人可达范围（自身 + 兼任 + 上级链）∪ 资产归属组织的子树
            for (const orgId of this.ctx.resourceCore.actorOrgScope(actor))
                allowedOrgs.add(orgId);
            const asset = options.assetType && options.assetId ? this.describe(options.assetType, options.assetId) : undefined;
            if (asset?.orgId)
                for (const id of subtree(asset.orgId))
                    allowedOrgs.add(id);
        }
        const orgs = allOrgs.filter((org) => allowedOrgs.has(org.id) && (!needle || String(org.name ?? '').toLowerCase().includes(needle) || org.id.toLowerCase().includes(needle)))
            .map((org) => ({ id: org.id, name: org.name ?? org.id }));
        const users = iam.users().find(() => true)
            .filter((user) => (user.status === undefined || user.status === 'active') && allowedOrgs.has(user.orgId ?? '')
            && (!needle || String(user.displayName ?? '').toLowerCase().includes(needle) || String(user.username ?? user.id).toLowerCase().includes(needle)))
            .slice(0, 200)
            .map((user) => ({ id: user.id, name: user.displayName ?? user.id, ...(user.orgId ? { orgId: user.orgId } : {}) }));
        return { orgs, users };
    }
}
