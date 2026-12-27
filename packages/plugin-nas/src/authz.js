import { Service } from '@deepseek-ai/cordis';
import { newId, wrapPolicyDecision } from "../../platform-core/src/index.js";
import { t } from "../../platform-i18n/src/index.js";
import { AUTHZ_OPS, HIGH_RISK_OPS, buildOrgIndex, check as engineCheck, deriveRole, deriveScope, effectiveMatrix, normalizePath, findVacantLeaderOrgs, nearestLeaderOrg, reconcileOrgDirs, } from "./authz/engine.js";
/** 版本乐观锁冲突（REST 层映射 409）。 */
export class RulesVersionConflictError extends Error {
    currentVersion;
    constructor(currentVersion, expected) {
        super(t('规则版本冲突：当前 version={current}，请求 ifVersion={expected}（请重新读取后重试）', { current: currentVersion, expected }));
        this.name = 'RulesVersionConflictError';
        this.currentVersion = currentVersion;
    }
}
/** 成员文件访问面被拒（C2）：REST 层映射 403 并回显裁决编号与原因；拒绝事实已在服务层留痕。 */
export class NasMemberAccessDeniedError extends Error {
    code = 'NAS_MEMBER_ACCESS_DENIED';
    decisionId;
    decisionReasons;
    constructor(message, decisionId, decisionReasons) {
        super(message);
        this.name = 'NasMemberAccessDeniedError';
        this.decisionId = decisionId;
        this.decisionReasons = decisionReasons;
    }
}
const DENIED_ALERT_WINDOW_MS = 10 * 60_000;
const DENIED_ALERT_THRESHOLD = 10;
const DECISION_RETENTION_DAYS = 90;
// ---------------------------------------------------------------------------
// 服务
// ---------------------------------------------------------------------------
export class NasAuthzService extends Service {
    static provide = 'nasAuthz';
    /**
     * Service 级依赖（cordis 惰性解析）：iam=组织树/身份映射/动态组（外部插件依赖），
     * nasRegistry=同插件文件网关客户端（对账 job 枚举目录用）。插件级 inject 不自引用，
     * 同插件服务经 Service.inject 声明，避免插件装载期自依赖死锁。
     */
    static inject = ['iam', 'nasRegistry'];
    denyWindows = new Map();
    lastDecisionPruneAt = 0;
    constructor(ctx) {
        super(ctx, 'nasAuthz');
        // 判定留痕异步化（R2）：check 只发事件不落库，订阅侧兜住全部存储异常
        ctx.platformBus.on('nas.authz.decision', (payload) => {
            try {
                const record = payload;
                this.decisions().insert({ ...record, id: newId('adz') });
            }
            catch (error) {
                this.ctx.logger('nasAuthz').warn('判定留痕落库失败', error);
            }
        });
        // C 组漂移告警（R5）：IAM 动态组重算漂移 → 平台告警中心
        ctx.platformBus.on('nas.authz.cGroupDrift', (payload) => {
            const p = payload;
            this.ctx.audit.fire({
                severity: 'warning',
                title: t('动态用户组「{name}」成员漂移', { name: p.groupName }),
                message: t('+{added}/-{removed} 人（阈值 {threshold}）。该组被 NAS 数据权限 C 角色引用，跨域只读范围可能静默变化，请复核。', { added: p.addedCount, removed: p.removedCount, threshold: p.threshold }),
                resourceType: 'iam_group',
                resourceId: p.groupId,
            });
        });
        // 每日组织↔目录对账 job（R1）+ 留痕滚动清理；unref 不阻断进程退出
        const daily = setInterval(() => {
            void this.dailyReconcile().catch((error) => this.ctx.logger('nasAuthz').warn('对账 job 失败', error));
        }, 24 * 60 * 60_000);
        daily.unref?.();
        // share 审批执行器：审批通过自动写入 7 天 share 例外（§2.7 闭环）
        this.registerShareExecutor();
    }
    // -- 集合 ---------------------------------------------------------------
    rulesCollection() {
        return this.ctx.opsStorage.collection('nas:authzRules');
    }
    decisions() {
        return this.ctx.opsStorage.collection('nas:authzDecisions');
    }
    ownershipCollection() {
        return this.ctx.opsStorage.collection('nas:ownership');
    }
    // -- 文件所有权（上传者默认全权，2026-09-17 新增） -------------------------
    /** 登记所有权（上传/复制成功后调用）：按 (nasId, path) upsert，最后写入者持有。用户不可解析则忽略（匿名/机器写不登记）。 */
    recordOwnership(input) {
        const user = this.resolveUser(input.userId);
        if (!user)
            return undefined;
        const nas = this.nasDescriptor(input.nasId);
        const nasId = nas?.id ?? input.nasId;
        let path;
        try {
            path = normalizePath(input.path);
        }
        catch {
            return undefined;
        }
        const existing = this.ownershipCollection().findOne((item) => item.nasId === nasId && item.path === path);
        const now = new Date().toISOString();
        if (existing) {
            const updated = { ...existing, userId: user.id, userName: user.displayName, source: input.source ?? existing.source, createdAt: now, updatedAt: now };
            this.ownershipCollection().update(existing.id, updated);
            return updated;
        }
        return this.ownershipCollection().insert({ id: newId('own'), nasId, path, userId: user.id, userName: user.displayName, source: input.source ?? 'upload', createdAt: now, updatedAt: now });
    }
    /** 移除所有权（删除成功后调用，含子树）。返回移除条数。 */
    removeOwnershipFor(nasIdInput, paths) {
        const nas = this.nasDescriptor(nasIdInput);
        const nasId = nas?.id ?? nasIdInput;
        const targets = paths.map((p) => { try {
            return normalizePath(p);
        }
        catch {
            return '';
        } }).filter(Boolean);
        if (targets.length === 0)
            return 0;
        let removed = 0;
        for (const record of this.ownershipCollection().find((item) => item.nasId === nasId)) {
            if (targets.some((target) => record.path === target || record.path.startsWith(`${target}/`))) {
                this.ownershipCollection().remove(record.id);
                removed++;
            }
        }
        return removed;
    }
    /** 改写所有权路径（重命名/移动成功后调用，含子树前缀改写）。返回改写条数。 */
    rewriteOwnershipFor(nasIdInput, fromPath, toPath) {
        const nas = this.nasDescriptor(nasIdInput);
        const nasId = nas?.id ?? nasIdInput;
        let from;
        let to;
        try {
            from = normalizePath(fromPath);
            to = normalizePath(toPath);
        }
        catch {
            return 0;
        }
        let rewritten = 0;
        for (const record of this.ownershipCollection().find((item) => item.nasId === nasId)) {
            if (record.path === from || record.path.startsWith(`${from}/`)) {
                this.ownershipCollection().update(record.id, { ...record, path: `${to}${record.path.slice(from.length)}`, updatedAt: new Date().toISOString() });
                rewritten++;
            }
        }
        return rewritten;
    }
    listOwnership(filter) {
        return this.ownershipCollection().find((item) => {
            if (filter?.nasId && item.nasId !== filter.nasId)
                return false;
            if (filter?.userId && item.userId !== filter.userId)
                return false;
            if (filter?.path) {
                try {
                    return item.path === normalizePath(filter.path);
                }
                catch {
                    return false;
                }
            }
            return true;
        });
    }
    /** check 用：请求用户在这些路径上持有的所有权（精确路径匹配，身份经平台/钉钉双解析）。 */
    ownedPathsFor(nasIdInput, rawUserId, paths) {
        const user = this.resolveUser(rawUserId);
        if (!user)
            return [];
        const nas = this.nasDescriptor(nasIdInput);
        const nasId = nas?.id ?? nasIdInput;
        const wanted = new Set(paths.map((p) => { try {
            return normalizePath(p);
        }
        catch {
            return '';
        } }).filter(Boolean));
        if (wanted.size === 0)
            return [];
        return this.ownershipCollection().find((item) => item.nasId === nasId && item.userId === user.id && wanted.has(item.path)).map((item) => item.path);
    }
    // -- 规则 -----------------------------------------------------------------
    getRules() {
        const existing = this.rulesCollection().get('singleton');
        if (existing)
            return existing;
        return this.rulesCollection().insert({
            id: 'singleton',
            version: 1,
            tenantId: 't_default',
            exceptions: [],
            cGroups: [],
            externalReadPaths: [],
            observeOnly: true,
            degradeAllToReadonly: false,
            shareLinkPolicy: { maxTtlSec: 2592000, allowPermanent: false, permanentPermission: 'nas.authz.write' },
        });
    }
    /**
     * 更新规则（乐观锁）：ifVersion 必须等于当前 version，否则抛 RulesVersionConflictError。
     * cGroups 支持按动态组名引用（与导入一致，消除部署间 ID 耦合；解析不到的名称直接报错）。
     * 变更落审计（调用方 changeLog 由 REST 层补记）；C 组引用变化回写 iam 组标记（drift 联动）。
     */
    updateRules(patch, ifVersion, actor) {
        const current = this.getRules();
        if (typeof ifVersion !== 'number' || ifVersion !== current.version) {
            throw new RulesVersionConflictError(current.version, ifVersion);
        }
        let cGroups = current.cGroups;
        if (patch.cGroups !== undefined) {
            const { ids, unresolved } = this.resolveCGroupNames(patch.cGroups);
            if (unresolved.length > 0)
                throw new Error(t('C 关联动态用户组不存在：{names}（请先在组织账号创建同名动态组）', { names: unresolved.join('、') }));
            cGroups = ids;
        }
        const next = {
            ...current,
            ...(patch.matrixOverrides !== undefined ? { matrixOverrides: patch.matrixOverrides } : {}),
            ...(patch.exceptions !== undefined ? { exceptions: this.normalizeExceptions(patch.exceptions, current, actor) } : {}),
            cGroups,
            ...(patch.externalReadPaths !== undefined ? { externalReadPaths: patch.externalReadPaths } : {}),
            ...(patch.observeOnly !== undefined ? { observeOnly: patch.observeOnly } : {}),
            ...(patch.degradeAllToReadonly !== undefined ? { degradeAllToReadonly: patch.degradeAllToReadonly } : {}),
            ...(patch.shareLinkPolicy !== undefined ? { shareLinkPolicy: patch.shareLinkPolicy } : {}),
            updatedBy: actor,
        };
        next.version = current.version + 1;
        this.syncCGroupFlags(next.cGroups);
        const saved = this.rulesCollection().update('singleton', next);
        this.ctx.platformBus.emit('nas.authz.rulesChanged', { version: saved.version, actor });
        return saved;
    }
    /**
     * 种子导入（幂等）：与 hermes_nas_rbac_rules.json 等价的规则快照。
     * cGroups 支持按动态组名解析；内容与现规则一致时不升版本（幂等）。
     */
    importRules(seed, actor) {
        const current = this.getRules();
        const { ids: groupIds, unresolved } = this.resolveCGroupNames(seed.cGroups ?? []);
        const mergedExceptions = seed.exceptions !== undefined
            ? this.normalizeExceptions(seed.exceptions.map((exception) => ({
                ...exception,
                id: exception.id ?? `exc_${newId('e').slice(4)}`,
            })), current, actor)
            : current.exceptions;
        const candidate = {
            matrixOverrides: seed.matrixOverrides ?? current.matrixOverrides ?? {},
            exceptions: mergedExceptions,
            cGroups: seed.cGroups !== undefined ? groupIds : current.cGroups,
            externalReadPaths: seed.externalReadPaths ?? current.externalReadPaths,
            observeOnly: seed.observeOnly ?? current.observeOnly,
            degradeAllToReadonly: seed.degradeAllToReadonly ?? current.degradeAllToReadonly,
        };
        const unchanged = JSON.stringify(candidate.matrixOverrides ?? {}) === JSON.stringify(current.matrixOverrides ?? {})
            && JSON.stringify(candidate.exceptions) === JSON.stringify(current.exceptions)
            && JSON.stringify(candidate.cGroups) === JSON.stringify(current.cGroups)
            && JSON.stringify(candidate.externalReadPaths) === JSON.stringify(current.externalReadPaths)
            && candidate.observeOnly === current.observeOnly
            && candidate.degradeAllToReadonly === current.degradeAllToReadonly;
        if (unchanged)
            return { changed: false, version: current.version, unresolvedGroups: unresolved };
        const saved = this.updateRules(candidate, current.version, actor);
        return { changed: true, version: saved.version, unresolvedGroups: unresolved };
    }
    /** 追加例外（share 审批产物 / 运维手工授权），自动升版本。 */
    addException(exception, actor) {
        const current = this.getRules();
        const record = {
            ...exception,
            id: exception.id ?? `exc_${newId('e').slice(4)}`,
            createdAt: new Date().toISOString(),
        };
        this.updateRules({ exceptions: [...current.exceptions, record] }, current.version, actor);
        return record;
    }
    listExceptions() {
        return this.getRules().exceptions;
    }
    // -- 判定 -----------------------------------------------------------------
    /**
     * 五步判定（入口）：身份解析（平台 userId / 钉钉 userId 反查）→ 取数装配 → 纯函数引擎 → 留痕。
     * fail-closed：任何取数失败（用户不存在/NAS 不存在/作用域未命中）都产出带理由的 deny。
     */
    check(input) {
        const caller = input.caller ?? 'unknown';
        const op = AUTHZ_OPS.includes(input.op) ? input.op : undefined;
        const rules = this.getRules();
        const paths = (Array.isArray(input.paths) ? input.paths : [input.paths]).map(String).filter(Boolean);
        const unsupportedReason = t('op.unsupported：未知操作 {op}', { op: input.op });
        const base = {
            observeOnly: rules.observeOnly,
            override: input.override === true,
            cTag: false,
            scope: [],
            reasons: [],
            perPath: [],
            decision: 'deny',
        };
        if (!op)
            return { ...base, reasons: [unsupportedReason], perPath: paths.map((path) => ({ path, decision: 'deny', reasons: [unsupportedReason] })) };
        const user = this.resolveUser(input.userId);
        const nas = this.nasDescriptor(input.nasId);
        // 网关回调以 NAS IP 充当 nasId（其天然只知 IP）：统一收敛到平台资产 ID，
        // 保证例外/规则的 nasId 按键一致命中（否则 IP 字面量 ≠ 资产 ID，显式授权永不生效）。
        const canonicalNasId = nas?.id ?? input.nasId;
        const orgIndex = this.orgIndex();
        const ownedPaths = this.ownedPathsFor(canonicalNasId, input.userId, paths);
        const engineUser = user
            ? { id: user.id, displayName: user.displayName, orgId: user.orgId, ...(user.primaryOrgId !== undefined ? { primaryOrgId: user.primaryOrgId } : {}), ...(user.accountType !== undefined ? { accountType: user.accountType } : {}), status: user.status }
            : undefined;
        const decision = engineCheck({ userId: input.userId, nasId: canonicalNasId, paths, op, ...(input.override !== undefined ? { override: input.override } : {}) }, {
            orgIndex,
            ...(engineUser !== undefined ? { user: engineUser } : {}),
            ...(nas !== undefined ? { nas } : {}),
            rules,
            cGroupHits: this.cGroupHits(user?.id ?? input.userId, rules.cGroups),
            ...(ownedPaths.length > 0 ? { ownedPaths: ownedPaths } : {}),
        });
        // 统一决策表达（W3-T5 契约 §11）：引擎结论经 wrapPolicyDecision 包装取 decisionId，
        // 随既有判定留痕（nas.authz.decision → nas:authzDecisions）落账——不重写引擎，决策可回查
        const policyDecision = wrapPolicyDecision(decision.decision === 'allow', decision.reasons);
        // decisionId（C2）随判定一并返回：成员文件访问面拒绝时回显给调用方，与留痕可对账
        const enriched = { ...decision, decisionId: policyDecision.decisionId, ...(user ? { userName: user.displayName } : {}), ...(nas?.name ? { nasName: nas.name } : {}) };
        // 留痕与告警（fire-and-forget；deny 全量、高危 op 全量留痕）
        const highRisk = HIGH_RISK_OPS.has(op);
        if (decision.decision === 'deny' || highRisk) {
            this.ctx.platformBus.emit('nas.authz.decision', {
                nasId: canonicalNasId, userId: user?.id ?? input.userId, ...(user ? { userName: user.displayName } : {}),
                op, paths, decision: decision.decision, ...(decision.role !== undefined ? { role: decision.role } : {}),
                scope: decision.scope, reasons: decision.reasons, ...(decision.ruleId !== undefined ? { ruleId: decision.ruleId } : {}),
                caller, override: input.override === true, observeOnly: rules.observeOnly, highRisk,
                decisionId: policyDecision.decisionId,
            });
        }
        if (decision.decision === 'deny' && rules.observeOnly === false) {
            this.trackDeniedBurst(user?.id ?? input.userId, { nasId: canonicalNasId, op, paths });
            this.ctx.platformBus.emit('nas.authz.denied', {
                userId: user?.id ?? input.userId, userName: user?.displayName ?? input.userId,
                nasId: input.nasId, op, paths, reasons: decision.reasons, caller,
            });
        }
        this.pruneDecisionsIfNeeded();
        return enriched;
    }
    /**
     * 成员文件访问面（C2，2026-12-01）：平台侧强制执行数据权限引擎——不受 observeOnly 观察模式影响。
     * 面向持 nas.fs.use 的普通成员：每次文件操作前按路径判定，任一路径 deny 即整体拒绝并留痕
     * （审计带裁决编号与原因）。观察模式只约束「网关侧」是否拦截，平台侧成员面恒为硬约束。
     *   - 调用方须为在册账号：机器身份不得走成员面（由调用方在进入前判定并拒绝）；
     *   - 取数失败一律 deny（引擎自身 fail-closed）。
     */
    assertMemberFileAccess(input) {
        const verdict = this.check({ ...input, caller: input.caller ?? 'member-surface' });
        if (verdict.decision === 'allow')
            return { decisionId: verdict.decisionId, ...(verdict.role !== undefined ? { role: verdict.role } : {}), scope: verdict.scope };
        // 强制留痕：成员面的拒绝不区分 observeOnly（nas.authz.denied 供告警与审计消费）
        const userName = this.resolveUser(input.userId)?.displayName ?? input.userId;
        this.ctx.platformBus.emit('nas.authz.denied', {
            userId: input.userId, userName, nasId: input.nasId, op: input.op, paths: input.paths,
            reasons: verdict.reasons, caller: input.caller ?? 'member-surface', enforced: 'platform-member-surface',
            decisionId: verdict.decisionId,
        });
        throw new NasMemberAccessDeniedError(t('成员文件访问被拒绝：数据权限未放行 {op} {paths}（{reasons}）', { op: input.op, paths: input.paths.join('、'), reasons: verdict.reasons.join('；') || t('未命中授权范围') }), verdict.decisionId, verdict.reasons);
    }
    /** scope 查询（hermes/控制台收敛 list/search 枚举范围；亦是网关降级快照的数据源）。 */
    scopeOf(nasId, userId) {
        const rules = this.getRules();
        const user = this.resolveUser(userId);
        const nas = this.nasDescriptor(nasId);
        if (!user || !nas) {
            return {
                cTag: false, scope: [], matrix: effectiveMatrix(rules), observeOnly: rules.observeOnly,
                degradeAllToReadonly: rules.degradeAllToReadonly,
                reasons: [!user ? t('user-not-found：账号不存在或未同步') : t('nas-not-found：NAS 资产不存在')],
            };
        }
        const orgIndex = this.orgIndex();
        const engineUser = { id: user.id, displayName: user.displayName, orgId: user.orgId, ...(user.primaryOrgId !== undefined ? { primaryOrgId: user.primaryOrgId } : {}), ...(user.accountType !== undefined ? { accountType: user.accountType } : {}), status: user.status };
        const derived = deriveRole(engineUser, orgIndex);
        const scope = deriveScope(engineUser, nas, orgIndex);
        const reasons = [];
        if (scope.via === 'none')
            reasons.push(t('nas.no-scope：未命中该 NAS 的接入组织锚点（{reason}）', { reason: scope.reason }));
        if (derived.special)
            reasons.push(t('account.special：特殊账号态 {special}', { special: derived.special }));
        return {
            ...(derived.role !== undefined ? { role: derived.role } : {}),
            ...(derived.special !== undefined ? { special: derived.special } : {}),
            cTag: this.cGroupHits(user.id, rules.cGroups).length > 0,
            scope: scope.prefixes,
            matrix: effectiveMatrix(rules),
            observeOnly: rules.observeOnly,
            degradeAllToReadonly: rules.degradeAllToReadonly,
            reasons,
            ...(nas.name ? { nasName: nas.name } : {}),
            userName: user.displayName,
        };
    }
    // -- 治理：负责人悬空 / 组织目录对账 / share 审批 ------------------------------
    /** 负责人悬空扫描：leaderUserIds 为空（限挂了账号的组织）→ leaderVacant 事件 + 告警。 */
    scanLeaderVacancy() {
        const iam = this.ctx.iam;
        const withUsers = new Set(iam.users().all().map((user) => user.orgId));
        const orgIndex = this.orgIndex();
        const vacant = findVacantLeaderOrgs(orgIndex, { withUserOrgIds: withUsers });
        for (const org of vacant) {
            this.ctx.platformBus.emit('nas.authz.leaderVacant', { orgId: org.id, orgName: org.name });
            this.ctx.audit.fire({
                severity: 'info',
                title: t('组织「{name}」负责人悬空', { name: org.name }),
                message: t('leaderUserIds 为空：该部门 delete/share 按矩阵无人可执行。可在控制台「组织与账号」选中该组织 →「设置负责人」手动绑定（锁定后不被连接器同步覆盖，清空即恢复跟随同步），或在钉钉侧配置部门负责人后触发同步。'),
                resourceType: 'org',
                resourceId: org.id,
            });
        }
        return vacant.map((org) => ({ orgId: org.id, orgName: org.name }));
    }
    /** 组织↔目录对账（每日 job；亦由 REST 手动触发）：对在线 NAS 比对一级目录与组织树。 */
    async dailyReconcile() {
        const report = [];
        const orgIndex = this.orgIndex();
        for (const nasEntity of this.ctx.resourceCore.list('nas', { status: 'online' })) {
            const nas = this.nasDescriptor(nasEntity.id);
            if (!nas)
                continue;
            let dirNames = [];
            try {
                const shares = await this.ctx.nasRegistry.listShares(nasEntity.id);
                dirNames = this.extractDirNames(shares);
            }
            catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                this.ctx.logger('nasAuthz').warn(`对账：NAS ${nasEntity.name} 目录枚举失败`, error);
                report.push({ nasId: nasEntity.id, nasName: nasEntity.name, findings: [], error: message });
                continue;
            }
            const findings = reconcileOrgDirs(dirNames, nas, orgIndex);
            if (findings.length > 0) {
                this.ctx.platformBus.emit('nas.authz.dirOrphan', { nasId: nasEntity.id, nasName: nasEntity.name, findings });
                this.ctx.audit.fire({
                    severity: 'info',
                    title: t('NAS「{name}」组织目录对账发现 {count} 处不匹配', { name: nasEntity.name, count: findings.length }),
                    message: findings.map((finding) => finding.detail).join('；'),
                    resourceType: 'nas',
                    resourceId: nasEntity.id,
                });
            }
            report.push({ nasId: nasEntity.id, nasName: nasEntity.name, findings });
        }
        this.pruneDecisionsIfNeeded();
        return report;
    }
    /**
     * share 申请（dev-plan-nas-authz §2.7）：成员 T/M share 被拒后经 hermes/控制台发起，
     * 审批人自动路由 = 沿申请者组织链向上找最近非空负责人，找不到升级 resource_admin 兜底。
     */
    async requestShareApproval(input) {
        const iam = this.ctx.iam;
        const user = this.resolveUser(input.userId);
        if (!user)
            throw new Error(t('申请账号不存在：{id}', { id: input.userId }));
        const orgIndex = this.orgIndex();
        const nearest = nearestLeaderOrg(orgIndex, user.primaryOrgId ?? user.orgId);
        let approverSuggestion = { leaderUserIds: [] };
        let escalated = false;
        let approverNameHint;
        if (nearest) {
            approverSuggestion = { orgId: nearest.orgId, orgName: nearest.orgName, leaderUserIds: nearest.leaderUserIds };
            approverNameHint = t('自动路由：{org} 负责人', { org: nearest.orgName });
        }
        else {
            escalated = true;
            const admins = iam.users().all().filter((candidate) => candidate.status === 'active' && candidate.roleIds.some((roleId) => iam.roles().get(roleId)?.code === 'resource_admin'));
            approverSuggestion = { leaderUserIds: admins.map((admin) => admin.id) };
            approverNameHint = t('未找到组织链负责人，升级 resource_admin 兜底（{names}）', { names: admins.map((admin) => admin.displayName).join('、') || t('暂无') });
        }
        const nas = this.ctx.resourceCore.get('nas', input.nasId);
        const approval = this.ctx.audit.createApproval({
            kind: 'nas.share',
            // WP-10/L1（QA A-06）：L4 高危统一高风险——通过需二次确认 + 公司级终审标记
            riskLevel: 'high',
            title: t('NAS 分享申请：{user} → {nas} {path}', { user: user.displayName, nas: nas?.name ?? input.nasId, path: input.path }),
            payload: {
                nasId: input.nasId, path: input.path, userId: user.id, userName: user.displayName,
                ...(input.reason ? { reason: input.reason } : {}),
                approverSuggestion, escalated, approverNameHint,
            },
            requesterId: user.id,
            requesterName: input.requesterName ?? user.displayName,
        });
        return { approvalId: approval.id, approverSuggestion, escalated };
    }
    /** 注册 share 审批执行器：审批通过 → 写入 7 天有效 share allow 例外（事由留痕）。 */
    registerShareExecutor() {
        return this.ctx.audit.registerExecutor('nas.share', async (payload) => {
            const { nasId, path, userId, userName, reason } = payload;
            const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60_000).toISOString();
            const exception = this.addException({
                effect: 'allow', nasId, path, ops: ['share'], userIds: [userId],
                ...(expiresAt ? { expiresAt } : {}), note: reason ? t('share 审批通过：{reason}', { reason }) : t('share 审批通过'), createdBy: 'approval:nas.share',
            }, 'approval:nas.share');
            this.ctx.audit.record({
                type: 'authz', actorType: 'system', actorId: 'nasAuthz', actorName: t('NAS 数据权限'),
                action: 'nas.authz.share_granted', resourceType: 'nas', resourceId: nasId,
                resourceName: this.ctx.resourceCore.get('nas', nasId)?.name ?? nasId,
                result: 'ok', detail: t('{user} 获得 {path} 分享授权（例外 {id}，{expiresAt} 到期）', { user: userName ?? userId, path, id: exception.id, expiresAt }),
            });
            return { exceptionId: exception.id, expiresAt };
        });
    }
    // -- 内部装配 -------------------------------------------------------------
    /** 身份解析：平台 userId 优先，其次钉钉等三方 userId 反查 identityLinks（事实源）。 */
    resolveUser(userId) {
        const iam = this.ctx.iam;
        const direct = iam.users().get(userId);
        if (direct)
            return { id: direct.id, displayName: direct.displayName, orgId: direct.orgId, ...(direct.primaryOrgId !== undefined ? { primaryOrgId: direct.primaryOrgId } : {}), ...(direct.accountType !== undefined ? { accountType: direct.accountType } : {}), status: direct.status };
        const link = iam.identityLinks().findOne((item) => item.providerUserId === userId);
        if (!link)
            return undefined;
        const user = iam.users().get(link.userId);
        if (!user)
            return undefined;
        return { id: user.id, displayName: user.displayName, orgId: user.orgId, ...(user.primaryOrgId !== undefined ? { primaryOrgId: user.primaryOrgId } : {}), ...(user.accountType !== undefined ? { accountType: user.accountType } : {}), status: user.status };
    }
    orgIndex() {
        const iam = this.ctx.iam;
        return buildOrgIndex(iam.orgs().all().map((org) => ({ id: org.id, name: org.name, parentId: org.parentId, leaderUserIds: iam.leadersOf(org.id) })));
    }
    /** NAS 引擎描述符：rootPath/orgRoot/orgPathOverrides（access 组属性；映射表为 JSON 文本或对象）。
     *  nasId 兼容两种形态：平台资产 ID，或网关侧天然持有的 NAS IP（按 attrs.nasIp 反查）。 */
    nasDescriptor(nasId) {
        let entity = this.ctx.resourceCore.get('nas', nasId);
        if (!entity && /\d+(\.\d+){3}$/.test(nasId.trim())) {
            entity = this.ctx.resourceCore.list('nas').find((candidate) => String(candidate.attrs['nasIp'] ?? '') === nasId.trim());
        }
        if (!entity)
            return undefined;
        const rawOverrides = entity.attrs['orgPathOverrides'];
        let overrides;
        if (typeof rawOverrides === 'string' && rawOverrides.trim()) {
            try {
                const parsed = JSON.parse(rawOverrides);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
                    overrides = Object.fromEntries(Object.entries(parsed).map(([key, value]) => [key, String(value)]));
            }
            catch {
                throw new Error(t('NAS「{name}」orgPathOverrides 不是合法 JSON', { name: entity.name }));
            }
        }
        else if (rawOverrides && typeof rawOverrides === 'object' && !Array.isArray(rawOverrides)) {
            overrides = Object.fromEntries(Object.entries(rawOverrides).map(([key, value]) => [key, String(value)]));
        }
        return {
            id: entity.id,
            name: entity.name,
            rootPath: String(entity.attrs['rootPath'] ?? '/'),
            ...(entity.attrs['orgRoot'] !== undefined && String(entity.attrs['orgRoot']).trim() !== '' ? { orgRoot: String(entity.attrs['orgRoot']).trim() } : {}),
            ...(overrides !== undefined ? { orgPathOverrides: overrides } : {}),
        };
    }
    cGroupHits(userId, cGroups) {
        if (cGroups.length === 0)
            return [];
        const iam = this.ctx.iam;
        return cGroups.filter((groupId) => {
            try {
                return iam.resolveGroupMembers(groupId).some((member) => member.id === userId);
            }
            catch {
                return false;
            }
        });
    }
    trackDeniedBurst(userId, context) {
        const now = Date.now();
        const times = (this.denyWindows.get(userId) ?? []).filter((time) => now - time < DENIED_ALERT_WINDOW_MS);
        times.push(now);
        this.denyWindows.set(userId, times);
        if (times.length > DENIED_ALERT_THRESHOLD) {
            // evaluateAlerts 对自定义 metric 统一读 context.value（count 同步提供便于告警文案）
            this.ctx.audit.evaluateAlerts('nas_authz_denied', { value: times.length, count: times.length, userId, ...context, resourceType: 'nas', resourceId: context.nasId });
        }
    }
    /** 留痕保留策略：普通记录 90 天滚动清理；delete/share/admin 高危永久保留。节流每小时一次。 */
    pruneDecisionsIfNeeded() {
        const now = Date.now();
        if (now - this.lastDecisionPruneAt < 60 * 60_000)
            return;
        this.lastDecisionPruneAt = now;
        try {
            const cutoff = new Date(now - DECISION_RETENTION_DAYS * 24 * 60 * 60_000).toISOString();
            for (const record of this.decisions().find((item) => !item.highRisk && item.createdAt < cutoff)) {
                this.decisions().remove(record.id);
            }
        }
        catch (error) {
            this.ctx.logger('nasAuthz').warn('判定留痕清理失败', error);
        }
    }
    normalizeExceptions(exceptions, current, actor) {
        for (const exception of exceptions) {
            if (!exception.effect || !['allow', 'deny'].includes(exception.effect))
                throw new Error(t('例外 effect 非法：{value}', { value: String(exception.effect) }));
            if (!exception.nasId)
                throw new Error(t('例外必须指定 nasId'));
            if (!exception.path)
                throw new Error(t('例外必须指定 path'));
            if (!Array.isArray(exception.ops) || exception.ops.length === 0 || exception.ops.some((op) => !AUTHZ_OPS.includes(op))) {
                throw new Error(t('例外 ops 非法：{value}', { value: JSON.stringify(exception.ops) }));
            }
            if (exception.expiresAt !== undefined && Number.isNaN(Date.parse(exception.expiresAt)))
                throw new Error(t('例外 expiresAt 非法：{value}', { value: String(exception.expiresAt) }));
        }
        // 合并语义：同 id 覆盖、新增追加、未出现在补丁中的既有例外保留（幂等导入靠内容比对）
        const byId = new Map(current.exceptions.map((exception) => [exception.id, exception]));
        for (const exception of exceptions) {
            byId.set(exception.id, { ...byId.get(exception.id), ...exception, createdBy: byId.get(exception.id)?.createdBy ?? actor });
        }
        return [...byId.values()];
    }
    /** C 组名 → 组 id 解析（导入/更新按名引用，消除部署间 ID 耦合）。 */
    resolveCGroupNames(names) {
        const iam = this.ctx.iam;
        const ids = [];
        const unresolved = [];
        for (const nameOrId of names) {
            const byId = iam.groups().get(nameOrId);
            if (byId) {
                ids.push(byId.id);
                continue;
            }
            const byName = iam.groups().findOne((group) => group.name === nameOrId);
            if (byName) {
                ids.push(byName.id);
                continue;
            }
            unresolved.push(nameOrId);
        }
        return { ids, unresolved };
    }
    /** 回写动态组 authzRoleC 标记（drift 告警联动：C 关联组任何漂移都告警）。 */
    syncCGroupFlags(cGroups) {
        const iam = this.ctx.iam;
        const referenced = new Set(cGroups);
        for (const group of iam.groups().all()) {
            const shouldBeMarked = referenced.has(group.id);
            if (shouldBeMarked && group.authzRoleC !== true)
                iam.groups().update(group.id, { authzRoleC: true });
            if (!shouldBeMarked && group.authzRoleC === true)
                iam.groups().update(group.id, { authzRoleC: false });
        }
    }
    /** 从网关 fs_list_shares 响应提取一级目录名（容错：content 块数组 / JSON 文本 / 对象）。 */
    extractDirNames(payload) {
        const collect = (input) => {
            if (typeof input === 'string') {
                try {
                    return collect(JSON.parse(input));
                }
                catch {
                    return [];
                }
            }
            if (Array.isArray(input))
                return input.flatMap((item) => collect(item));
            if (input && typeof input === 'object') {
                const record = input;
                if (Array.isArray(record['shares']))
                    return record['shares'];
                if (Array.isArray(record['files']))
                    return record['files'];
                return [record];
            }
            return [];
        };
        return collect(payload)
            .map((item) => String(item?.name ?? item?.path ?? '').replace(/^.*\//, '').trim())
            .filter(Boolean);
    }
}
export { WRITE_OPS, HIGH_RISK_OPS } from "./authz/engine.js";
