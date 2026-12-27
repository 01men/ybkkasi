import { defineTool } from "../../platform-core/src/index.js";
import { t as translate } from "../../platform-i18n/src/index.js";
export const name = 'skillhub-tools';
export const inject = ['tools', 'skillHub'];
/** 调用方身份投影（fail-closed）：一律取令牌解析结果，禁止从 args 读取身份。 */
const actorOf = (principal) => {
    if (!principal)
        throw new Error(translate('工具执行缺少身份上下文（fail-closed）'));
    return principal;
};
export function apply(ctx) {
    const t = ctx.tools;
    t.register(defineTool({
        name: 'skill_search',
        description: '搜索 Skill 市场（关键字/分类/标签，按下载量/评分/更新时间排序）。只返回调用者可见的 Skill：组织受限项按调用者归属组织（含兼任与上级部门链）收敛，未授权项按不存在处理。',
        permission: 'skill.read',
        parameters: {
            q: { type: 'string', description: '关键字' },
            category: { type: 'string', description: '分类' },
            tag: { type: 'string', description: '标签' },
            sort: { type: 'string', enum: ['downloads', 'rating', 'updated'], description: '排序' },
        },
        output: { type: 'object', additionalProperties: true },
        async execute(args, exec) {
            const hub = ctx.skillHub;
            const skills = hub.search({ ...args, viewer: hub.viewerOf(actorOf(exec.principal)) });
            return {
                total: skills.length,
                skills: skills.map((skill) => ({
                    id: skill.id, name: skill.name, slug: skill.slug, category: skill.category,
                    summary: skill.summary, version: skill.currentVersion, status: skill.status,
                    author: skill.authorName, riskLevel: skill.riskLevel, stats: skill.stats, tags: skill.tags,
                })),
            };
        },
    }));
    t.register(defineTool({
        name: 'skill_submit',
        description: '提交 Skill 到市场（自动进入静态扫描 → 两级审批流水线）。可选携带 skill.zip 包内容（base64，上架时经存储后端上传 NAS）。提交人与归属组织取调用凭证的身份，不接受自报；同名 Skill 已存在时仅作者本人或管理员可追加版本。',
        permission: 'skill.submit',
        parameters: {
            name: { type: 'string', required: true, description: 'Skill 名称' },
            content: { type: 'string', required: true, description: 'SKILL.md 全文' },
            category: { type: 'string', description: '分类' },
            tags: { type: 'array', description: '标签（分类以首个标签为准）' },
            summary: { type: 'string', description: '一句话简介' },
            version: { type: 'string', description: '版本号（新 Skill 默认 1.0.0，已有同名 Skill 默认递增次版本号）' },
            packageBase64: { type: 'string', description: 'skill.zip 包内容（base64，可选）' },
        },
        output: { type: 'object', additionalProperties: true },
        async execute(args, exec) {
            const principal = actorOf(exec.principal);
            const hub = ctx.skillHub;
            // A2：署名与归属一律由令牌解析——此前 authorId/authorName/orgId 是调用方必填参数并原样落库，
            // 持 skill.submit 者可用他人姓名或部门署名提交。解析不出归属组织即拒绝（fail-closed）。
            const author = hub.resolveAuthor(principal);
            if (!author)
                throw new Error(translate('无法解析调用者的归属组织，提交已拒绝（fail-closed）'));
            const skill = hub.submit({
                name: args.name,
                content: args.content,
                authorId: author.authorId,
                authorName: author.authorName,
                orgId: author.orgId,
                ...(args.category !== undefined ? { category: String(args.category) } : {}),
                ...(Array.isArray(args.tags) ? { tags: args.tags.map(String) } : {}),
                ...(args.summary !== undefined ? { summary: String(args.summary) } : {}),
                ...(args.version !== undefined && args.version !== '' ? { version: String(args.version) } : {}),
                ...(args.packageBase64 !== undefined ? { packageBase64: String(args.packageBase64) } : {}),
                asAdmin: hub.canAppendForOthers(principal.permissions),
            });
            return {
                id: skill.id, status: skill.status, version: skill.currentVersion,
                findings: skill.versions.at(-1)?.findings ?? [],
            };
        },
    }));
    t.register(defineTool({
        name: 'skill_approve',
        description: '审批 Skill 版本（domain 领域审批 / security 安全加签，高风险必须两級都过）。',
        permission: 'skill.approve',
        parameters: {
            skillId: { type: 'string', required: true, description: 'Skill ID' },
            version: { type: 'string', required: true, description: '版本号' },
            decision: { type: 'string', enum: ['approve', 'reject'], required: true, description: '审批结论' },
            level: { type: 'string', enum: ['domain', 'security'], required: true, description: '审批级别' },
            approverId: { type: 'string', required: true, description: '审批人用户 ID' },
            approverName: { type: 'string', required: true, description: '审批人姓名' },
            opinion: { type: 'string', required: true, description: '审批意见' },
        },
        output: { type: 'object', additionalProperties: true },
        async execute(args) {
            const skill = args.decision === 'approve'
                ? ctx.skillHub.approve(args.skillId, args.version, args.level, { id: args.approverId, name: args.approverName }, args.opinion)
                : ctx.skillHub.reject(args.skillId, args.version, { id: args.approverId, name: args.approverName }, args.opinion);
            return { id: skill.id, status: skill.status, versionStatus: skill.versions.find((item) => item.version === args.version)?.status };
        },
    }));
    t.register(defineTool({
        name: 'skill_publish',
        description: '上架已审批通过的 Skill 版本（版本不可变，旧版保留）。存储后端为 NAS 时自动打包上传 skill.zip（fail-closed）。',
        permission: 'skill.publish',
        parameters: {
            skillId: { type: 'string', required: true, description: 'Skill ID' },
            version: { type: 'string', required: true, description: '版本号' },
        },
        output: { type: 'object', additionalProperties: true },
        async execute(args) {
            const skill = await ctx.skillHub.publish(args.skillId, args.version, { id: 'platform', name: typeof args.actor === 'string' && args.actor ? args.actor : 'agent-tool' });
            const target = skill.versions.find((item) => item.version === args.version);
            return { id: skill.id, status: skill.status, package: target?.package ?? null };
        },
    }));
    t.register(defineTool({
        name: 'skill_install',
        description: '将市场 Skill 安装到指定 Agent（自动登记依赖关系并回填关联列表）。Skill 须对调用者可见，未授权项按不存在处理。',
        permission: 'skill.install',
        parameters: {
            skillId: { type: 'string', required: true, description: 'Skill ID' },
            version: { type: 'string', required: true, description: '版本号' },
            agentId: { type: 'string', required: true, description: '目标 Agent ID' },
        },
        output: { type: 'object', additionalProperties: true },
        async execute(args, exec) {
            const principal = actorOf(exec.principal);
            const hub = ctx.skillHub;
            const skillId = String(args.skillId);
            const agentId = String(args.agentId);
            // A3：不可见的 Skill 按不存在处理（与 REST install 同口径）
            if (!hub.visibleTo(hub.detail(skillId), hub.viewerOf(principal)))
                throw new Error(translate('Skill 不存在：{id}', { id: skillId }));
            const skill = hub.install(skillId, String(args.version), agentId, principal.name);
            return { id: skill.id, installs: skill.stats.installs, note: translate('依赖已登记到资源依赖图') };
        },
    }));
    t.register(defineTool({
        name: 'skill_deprecate',
        description: '弃用/强制下架 Skill（触发存量引用告警与迁移建议）。必须给出 reason。',
        permission: 'skill.publish',
        parameters: {
            skillId: { type: 'string', required: true, description: 'Skill ID' },
            reason: { type: 'string', required: true, description: '弃用原因' },
            force: { type: 'boolean', description: 'true 为强制下架（L4，建议走审批）' },
        },
        output: { type: 'object', additionalProperties: true },
        async execute(args) {
            const result = ctx.skillHub.deprecate(args.skillId, typeof args.actor === 'string' && args.actor ? args.actor : 'agent-tool', args.reason, args.force);
            return {
                id: result.skill.id, status: result.skill.status,
                referencingAgents: result.referencingAgents,
                note: translate('已发布 skill.deprecated 事件并触发存量引用告警'),
            };
        },
    }));
    // -- C3（2026-12-01）：员工维护本人名下 Skill 的自助面 --------------------------------
    // 此前纯 MCP 客户端下员工无法盘点、改市场信息、重传包，也取不到 SKILL.md——这些只有 REST 才有。
    // 权限点统一取 skill.submit（与 REST 同口径，member 起即持有；上架仍须两级审批）；
    // 写边界在服务层按作者裁定：工具面不传 asAdmin，只有作者本人能改自己的 Skill。
    /** 机器取用主体的计量归因：按凭证关联资源（agent: / app:），不冒充个人。 */
    const fetchSubjectOf = (principal) => principal.kind === 'human' ? 'user' : (principal.refType === 'agent' || principal.refType === 'app' ? principal.refType : 'user');
    t.register(defineTool({
        name: 'skill_mine',
        description: '列出本人提交的 Skill（含在途与已驳回）：名称、当前版本、状态、分类、可见性，以及最近一个版本的扫描发现与驳回原因。用于盘点「我提交过什么、卡在哪一步」。',
        permission: 'skill.submit',
        parameters: {
            status: { type: 'string', enum: ['draft', 'scanning', 'pending_approval', 'rejected', 'published', 'deprecated', 'offline'], description: '按状态过滤' },
        },
        output: { type: 'object', additionalProperties: true },
        async execute(args, exec) {
            const principal = actorOf(exec.principal);
            const actorId = principal.userId ?? principal.principalId;
            const skills = ctx.skillHub.skills().find((skill) => skill.authorId === actorId && (!args.status || skill.status === args.status))
                .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
            return {
                total: skills.length,
                skills: skills.map((skill) => {
                    const latest = skill.versions.find((item) => item.version === skill.currentVersion);
                    return {
                        id: skill.id, name: skill.name, slug: skill.slug, status: skill.status, version: skill.currentVersion,
                        category: skill.category, tags: skill.tags, visibility: skill.visibility, summary: skill.summary,
                        versionStatus: latest?.status,
                        ...(latest?.rejectedReason ? { rejectedReason: latest.rejectedReason } : {}),
                        ...(latest?.findings?.length ? { findings: latest.findings } : {}),
                    };
                }),
            };
        },
    }));
    t.register(defineTool({
        name: 'skill_update',
        description: '修改本人 Skill 的市场信息（名称 / 分类 / 标签 / 简介 / 描述 / 可见性 / 适用模型 / 依赖）。Skill 标识与已有版本不变，不重走审批；SKILL.md 内容变更请提交新版本（skill_submit 同名追加）。仅作者本人可改。',
        permission: 'skill.submit',
        parameters: {
            skillId: { type: 'string', required: true, description: 'Skill ID' },
            name: { type: 'string', description: '新名称（标识 slug 不变）' },
            category: { type: 'string', description: '分类（平台标准类目；遗留值自动对齐并留痕）' },
            tags: { type: 'array', description: '标签（只放真正的标签；首个标签是类目名时同时作为分类）' },
            summary: { type: 'string', description: '一句话简介' },
            description: { type: 'string', description: '详细描述' },
            visibility: { type: 'string', enum: ['all', 'orgs'], description: '可见性：all=全员；orgs=指定组织（须同时给 targetOrgs）' },
            targetOrgs: { type: 'array', description: 'visibility=orgs 时的目标组织 ID 列表' },
            applicableModels: { type: 'array', description: '适用模型 slug 列表' },
            deps: { type: 'array', description: '前置依赖 Skill 的 slug 列表' },
        },
        output: { type: 'object', additionalProperties: true },
        async execute(args, exec) {
            const principal = actorOf(exec.principal);
            const skillId = String(args.skillId);
            const pick = (key) => (args[key] !== undefined ? { [key]: args[key] } : {});
            const patch = {
                ...pick('name'), ...pick('summary'), ...pick('description'),
                ...(args.category !== undefined ? { category: String(args.category) } : {}),
                ...(Array.isArray(args.tags) ? { tags: args.tags.map(String) } : {}),
                ...(Array.isArray(args.targetOrgs) ? { targetOrgs: args.targetOrgs.map(String) } : {}),
                ...(Array.isArray(args.applicableModels) ? { applicableModels: args.applicableModels.map(String) } : {}),
                ...(Array.isArray(args.deps) ? { deps: args.deps.map(String) } : {}),
                // 'groups' 无编辑面与目标组字段，一律 fail-closed，不在工具面开放
                ...(args.visibility === 'all' || args.visibility === 'orgs' ? { visibility: args.visibility } : {}),
            };
            if (Object.keys(patch).length === 0)
                throw new Error(translate('至少提供一个要修改的字段'));
            // 不传 asAdmin：工具面只允许作者本人（服务层按 authorId 裁定）
            const updated = ctx.skillHub.update(skillId, patch, { id: principal.userId ?? principal.principalId, name: principal.name });
            return {
                id: updated.id, name: updated.name, slug: updated.slug, category: updated.category, tags: updated.tags,
                legacyTags: updated.legacyTags ?? [], visibility: updated.visibility, targetOrgs: updated.targetOrgs,
                status: updated.status, version: updated.currentVersion, summary: updated.summary,
            };
        },
    }));
    t.register(defineTool({
        name: 'skill_package_replace',
        description: '重传本人 Skill 当前已发布版本的 skill.zip 资源包（原地替换，版本号不变）。必须同时提交包内新的 SKILL.md 全文（content）：先按上架同一套规则做静态扫描，阻断级问题直接拒绝、原包不动；通过才替换，警告级发现会把风险等级升为高。存储后端为 NAS 时自动重传（失败即中止）。',
        permission: 'skill.submit',
        parameters: {
            skillId: { type: 'string', required: true, description: 'Skill ID' },
            packageBase64: { type: 'string', required: true, description: '新的 skill.zip 包内容（base64）' },
            content: { type: 'string', required: true, description: '包内新的 SKILL.md 全文（用于替换前的静态扫描，并随包写回该版本）' },
        },
        output: { type: 'object', additionalProperties: true },
        async execute(args, exec) {
            const principal = actorOf(exec.principal);
            const updated = await ctx.skillHub.replacePackage(String(args.skillId), String(args.packageBase64), { id: principal.userId ?? principal.principalId, name: principal.name }, { content: String(args.content) });
            const target = updated.versions.find((item) => item.version === updated.currentVersion);
            return {
                id: updated.id, version: updated.currentVersion, riskLevel: updated.riskLevel, rescanned: true,
                findings: target?.findings ?? [], package: target?.package ?? null,
                ...(target?.findings?.some((finding) => finding.level === 'warn') ? { note: translate('扫描出现警告级发现，风险等级已升为高；如需安全加签请联系审批人') } : {}),
            };
        },
    }));
    t.register(defineTool({
        name: 'skill_get',
        description: '读取本人可见的 Skill 的 SKILL.md 全文（当前已发布版本，或指定版本）。获取动作自动登记下载计量与留痕。',
        permission: 'skill.read',
        parameters: {
            skillId: { type: 'string', required: true, description: 'Skill ID' },
            version: { type: 'string', description: '版本号；缺省当前版本' },
        },
        output: { type: 'object', additionalProperties: true },
        async execute(args, exec) {
            const principal = actorOf(exec.principal);
            const hub = ctx.skillHub;
            const skillId = String(args.skillId);
            const skill = hub.detail(skillId);
            if (!hub.visibleTo(skill, hub.viewerOf(principal)))
                throw new Error(translate('Skill 不存在：{id}', { id: skillId }));
            const version = args.version !== undefined && args.version !== '' ? String(args.version) : skill.currentVersion;
            const target = skill.versions.find((item) => item.version === version);
            // 在途版本只有作者与管理面可见（visibleTo 已裁定）；未发布版本不登记下载计量
            if (target?.status !== 'published')
                return { id: skill.id, name: skill.name, version, status: target?.status ?? 'missing', content: target?.content ?? '' };
            const { content } = hub.download(skillId, version, { id: principal.userId ?? principal.principalId, name: principal.name }, { subjectType: fetchSubjectOf(principal) });
            return { id: skill.id, name: skill.name, version, status: 'published', content };
        },
    }));
    t.register(defineTool({
        name: 'skill_package',
        description: '获取本人可见的 Skill 的 skill.zip 资源包（与 NAS 上架产物同源；当前已发布版本，或指定版本），以 base64 返回。获取动作自动登记下载计量与留痕。',
        permission: 'skill.read',
        parameters: {
            skillId: { type: 'string', required: true, description: 'Skill ID' },
            version: { type: 'string', description: '版本号；缺省当前已发布版本' },
        },
        output: { type: 'object', additionalProperties: true },
        async execute(args, exec) {
            const principal = actorOf(exec.principal);
            const hub = ctx.skillHub;
            const skillId = String(args.skillId);
            const skill = hub.detail(skillId);
            if (!hub.visibleTo(skill, hub.viewerOf(principal)))
                throw new Error(translate('Skill 不存在：{id}', { id: skillId }));
            const version = args.version !== undefined && args.version !== '' ? String(args.version) : skill.currentVersion;
            const pkg = hub.packageOf(skillId, version);
            hub.recordPackageFetch(skillId, version, { id: principal.userId ?? principal.principalId, name: principal.name }, { subjectType: fetchSubjectOf(principal) });
            return { id: skill.id, name: skill.name, version, filename: pkg.filename, sizeBytes: pkg.buffer.length, packageBase64: pkg.buffer.toString('base64') };
        },
    }));
}
