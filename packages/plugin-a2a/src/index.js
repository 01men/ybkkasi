import { Service } from '@deepseek-ai/cordis';
import { newId, createRestGate, PlatformEvents, normalizeAssetCategory, } from "../../platform-core/src/index.js";
import { t } from "../../platform-i18n/src/index.js";
import { PermissionCatalog } from "../../plugin-iam/src/index.js";
import { DATA_CLASS_RANK } from "../../plugin-modelgw/src/index.js";
import { nonbillableUsage } from "../../plugin-usage/src/index.js";
import { generateEd25519KeyPair } from "../../platform-core/src/signature.js";
import { createPublicKey } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { signAgentCard } from "./card.js";
import { NEGOTIATION_MAX_ROUNDS, negotiateMode, normalizeAutonomy, parseNegotiationDecision, } from "./negotiate.js";
export const A2A_TERMINAL_STATES = ['completed', 'failed', 'canceled', 'rejected'];
// ---------------------------------------------------------------------------
// 服务
// ---------------------------------------------------------------------------
export class A2aCollabService extends Service {
    static provide = 'a2aCollab';
    constructor(ctx) {
        super(ctx, 'a2aCollab');
        // UHP 执行进度 → 八态状态机推进（只走事件总线纪律）
        ctx.platformBus.on('a2a.task.progress', (payload) => {
            try {
                this.onProgress(payload);
            }
            catch (error) {
                this.ctx.logger('a2a').error('a2a.task.progress 处理异常', error);
            }
        });
        // 审批驳回联动：a2a.task.authorize 工单被驳 → 任务终态 rejected（中断态治理闭环）
        ctx.platformBus.on(PlatformEvents.ApprovalDecided, (payload) => {
            const p = payload;
            if (p.approved)
                return;
            const approval = this.ctx.audit.approvals().get(p.approvalId);
            const taskId = String(approval?.payload?.['taskId'] ?? '');
            if (!approval || approval.kind !== 'a2a.task.authorize' || !taskId)
                return;
            const task = this.tasks().get(taskId);
            if (!task || task.state !== 'auth_required')
                return;
            this.transition(task.taskId, 'rejected', t('授权审批被驳回（{approver}）', { approver: String(payload.approverName ?? '审批人') }));
        });
    }
    // -- 集合 -----------------------------------------------------------------
    tasks() {
        return this.ctx.opsStorage.collection('a2a:tasks', { durability: 'durable' });
    }
    rules() {
        return this.ctx.opsStorage.collection('a2a:rules', { durability: 'durable' });
    }
    patrols() {
        return this.ctx.opsStorage.collection('a2a:patrols', { durability: 'durable' });
    }
    cardKeys() {
        return this.ctx.opsStorage.collection('a2a:cardKeys', { durability: 'durable' });
    }
    // -- 卡片签名密钥（私钥只落盘 dataDir 0600，集合只存公钥——对齐 authn/market 语义）---------
    signingCache;
    signing() {
        if (this.signingCache)
            return this.signingCache;
        const keyFile = join(this.ctx.opsStorage.dataDirPath, 'a2a-card-signing-key.pem');
        let privateKeyPem;
        try {
            privateKeyPem = readFileSync(keyFile, 'utf8');
        }
        catch {
            const generated = generateEd25519KeyPair();
            writeFileSync(keyFile, generated.privateKeyPem, { mode: 0o600 });
            privateKeyPem = generated.privateKeyPem;
            this.ctx.logger('a2a').info('已生成 A2A Agent Card 签名密钥（Ed25519，私钥落盘 dataDir 0600）');
        }
        let entry = this.cardKeys().all()[0];
        if (!entry) {
            entry = this.cardKeys().insert({
                id: newId('key'),
                keyId: 'a2a-card-key-1',
                publicKeyBase64: createPublicKey(privateKeyPem).export({ format: 'der', type: 'spki' }).toString('base64'),
                algorithm: 'Ed25519',
                createdAt: new Date().toISOString(),
            });
        }
        this.signingCache = { keyId: entry.keyId, privateKeyPem, publicKeyBase64: entry.publicKeyBase64 };
        return this.signingCache;
    }
    // -- Agent Card：授权集投影 + 签名（声明以授权为权威，不接受自由填写）----------------------
    /** 技能投影：已上架 Skill（agent.attrs.skills）+ MCP 权限组（subjects 命中该 Agent）。 */
    projectSkills(agentId, attrs) {
        const skills = [];
        const slugs = Array.isArray(attrs['skills']) ? attrs['skills'].map(String) : [];
        for (const slug of slugs) {
            const skill = this.ctx.skillHub.skills().find((item) => item.slug === slug && item.status === 'published')[0];
            if (!skill)
                continue; // 未上架/已强制下架的 Skill 不投影（声明 ≤ 授权）
            skills.push({ id: `skill:${skill.slug}`, name: skill.name, description: skill.summary, tags: skill.tags.slice(0, 6) });
        }
        for (const group of this.ctx.mcpRegistry.permGroups().all()) {
            if (!group.subjects.some((subject) => subject.type === 'agent' && subject.id === agentId))
                continue;
            skills.push({ id: `mcp:${group.id}`, name: group.name, description: group.description || t('MCP 工具权限组'), tags: ['mcp'] });
        }
        return skills;
    }
    /** 密级天花板（渠道口径 public/internal/secret；缺省 internal——D14 业务密级不做按名直译）。 */
    dataClassCeilingOf(attrs) {
        const raw = String(attrs['a2aDataClassCeiling'] ?? '').trim();
        return raw === 'public' || raw === 'secret' ? raw : 'internal';
    }
    autonomyOf(attrs) {
        return normalizeAutonomy(attrs['autonomy']);
    }
    /**
     * Agent Card 自描述（Q-31/Q-32/E-7）：补齐外部 Agent「只靠卡片协作」所需的全部契约面——
     * SSE 事件地址、所需权限点、A2A 协议版本与���法面、计量双主体口径。
     * 卡片是 A2A 生态扩展性的天花板：字段缺一项，每接一个外部厂商 Agent 就要多一次人工适配。
     */
    cardBodyFor(agent) {
        const attrs = agent.attrs;
        const base = String(process.env.PLATFORM_PUBLIC_BASE ?? '').replace(/\/+$/, '');
        return {
            name: agent.name,
            description: String(attrs['description'] ?? ''),
            url: `${base}/api/agents/${agent.slug}/a2a`,
            version: '1.3.0',
            capabilities: { streaming: true, pushNotifications: false, stateTransitionHistory: true },
            defaultInputModes: ['text/plain', 'application/json'],
            defaultOutputModes: ['text/plain', 'application/json'],
            skills: this.projectSkills(agent.id, attrs),
            // Q-31：声明调用所需权限点（此前无 scopes，外部客户端只能猜）
            securitySchemes: {
                ybkMachineCredential: {
                    type: 'http',
                    scheme: 'bearer',
                    description: t('机器凭证令牌（POST /api/auth/client-credentials 换取，有效期 2 小时）'),
                    scopes: { 'agent.a2a.invoke': t('A2A 协作调用（派活/续答/取消/查询）') },
                },
            },
            // Q-31/Q-32/E-7：事件地址 + 计量双主体口径 + 协议版本与方��面
            eventsUrl: `${base}/v1/a2a/tasks/{taskId}/events`,
            extensions: [
                {
                    uri: 'urn:ybk:ext:governance:v1',
                    params: {
                        autonomy: this.autonomyOf(attrs),
                        runtime: String(attrs['runtime'] ?? 'dsh'),
                        dataClassCeiling: this.dataClassCeilingOf(attrs),
                        // 双主体口径（Q-32/E-7）：协作调用计量记在发起侧，模型用量记在本员工侧
                        meteringSubject: `agent:${agent.id}`,
                        callerMeteringSubject: 'agent:<callerAgentId>',
                    },
                },
                {
                    uri: 'urn:ybk:ext:protocol:v1',
                    params: {
                        protocol: 'a2a-jsonrpc',
                        protocolVersion: '1.3.0',
                        transport: 'json-rpc-2.0/http',
                        methods: 'message/send,message/stream,tasks/get,tasks/list,tasks/cancel',
                        streamingTransport: 'sse',
                        sseAuth: 'query-token',
                        wellKnown: `${base}/.well-known/agents/${agent.slug}/agent-card.json`,
                        directory: `${base}/api/a2a/directory`,
                        uhpDiscovery: `${base}/v1/uhp`,
                        uhpVersion: '2026-08-11',
                        envelope: 'jsonrpc',
                    },
                },
            ],
        };
    }
    cardFor(agent) {
        const { keyId, privateKeyPem } = this.signing();
        return signAgentCard(this.cardBodyFor(agent), privateKeyPem, keyId);
    }
    /** 平台级目录卡（含验签公钥——调用方先验签后采信）+ 协议面与目录入口（Q-31）。 */
    platformCard() {
        const { keyId, publicKeyBase64 } = this.signing();
        const base = String(process.env.PLATFORM_PUBLIC_BASE ?? '').replace(/\/+$/, '');
        const agents = this.ctx.resourceCore.list('agent').filter((item) => item.status === 'online');
        return {
            name: t('ybkkasi 企业数字员工协作目录'),
            version: '1.3.0',
            capabilities: { directory: true, streaming: true },
            signingKeys: [{ keyId, publicKeyBase64, algorithm: 'Ed25519' }],
            extensions: [{
                    uri: 'urn:ybk:ext:protocol:v1',
                    params: {
                        protocol: 'a2a-jsonrpc',
                        protocolVersion: '1.3.0',
                        transport: 'json-rpc-2.0/http',
                        methods: 'message/send,message/stream,tasks/get,tasks/list,tasks/cancel',
                        streamingTransport: 'sse',
                        sseAuth: 'query-token',
                        directory: `${base}/api/a2a/directory`,
                        uhpDiscovery: `${base}/v1/uhp`,
                        uhpVersion: '2026-08-11',
                        envelope: 'jsonrpc',
                    },
                }],
            agents: agents.map((agent) => ({
                slug: agent.slug,
                name: agent.name,
                autonomy: this.autonomyOf(agent.attrs),
                runtime: String(agent.attrs['runtime'] ?? 'dsh'),
                cardUrl: `${base}/.well-known/agents/${agent.slug}/agent-card.json`,
            })),
        };
    }
    /** 目录检索（跨运行时发现）：在线员工 + 卡片治理扩展字段投影。 */
    /**
     * 目录检索（跨运行时发现）：在线员工 + 卡片治理扩展字段投影。
     * 组织隔离（Q-4）：按调用方可见组织子树收敛——与 /api/agents 的 R11 口径一致，
     * 下级组织持 a2a.directory.read 只能看到本组织子树的协作对象。
     */
    directory(filter, caller) {
        const orgScope = caller ? this.visibleOrgIds(caller) : null;
        const entries = this.ctx.resourceCore.list('agent')
            .filter((agent) => agent.status === 'online')
            .filter((agent) => (orgScope === null || !caller ? true : this.canSeeOrg(caller, agent.id)))
            .map((agent) => {
            const card = this.cardBodyFor(agent);
            return {
                agentId: agent.id,
                slug: agent.slug,
                name: agent.name,
                description: card.description,
                avatar: String(agent.attrs['avatar'] ?? '🤖'),
                // 业务分类（各资产板块统一口径）：存量登记无该属性按「其他」归拢
                category: normalizeAssetCategory(agent.attrs['category']),
                url: card.url,
                skills: card.skills,
                autonomy: card.extensions[0].params.autonomy,
                runtime: card.extensions[0].params.runtime,
                dataClassCeiling: card.extensions[0].params.dataClassCeiling,
                meteringSubject: card.extensions[0].params.meteringSubject,
                updatedAt: agent.updatedAt,
            };
        });
        return entries
            .filter((entry) => (filter.category ? entry.category === filter.category : true))
            .filter((entry) => (filter.runtime ? entry.runtime === filter.runtime : true))
            .filter((entry) => (filter.autonomy ? entry.autonomy === filter.autonomy : true))
            .filter((entry) => {
            if (!filter.dataClass)
                return true;
            const wanted = filter.dataClass === 'public' || filter.dataClass === 'secret' ? filter.dataClass : 'internal';
            return DATA_CLASS_RANK[wanted] <= (DATA_CLASS_RANK[entry.dataClassCeiling] ?? 1);
        })
            .filter((entry) => {
            if (!filter.skill)
                return true;
            const needle = filter.skill.toLowerCase();
            return entry.skills.some((skill) => skill.id.toLowerCase().includes(needle) || skill.name.toLowerCase().includes(needle) || skill.tags.some((tag) => tag.toLowerCase().includes(needle)));
        })
            .filter((entry) => {
            if (!filter.q)
                return true;
            const needle = filter.q.toLowerCase();
            return entry.name.toLowerCase().includes(needle) || entry.description.toLowerCase().includes(needle) || entry.slug.toLowerCase().includes(needle);
        });
    }
    // -- 治理检查五项（受理后、转译 UHP 前；任一不过即 rejected 并留痕）-------------------------
    /**
     * 调用方与目标员工的归属关系（A4）：机器凭证按员工归属组织判定；OBO 链路（人类经员工凭证
     * 代表其发起协作，E-2/Q-6）另看真实发起人——两者任一成立即放行，且不留下误导性的拒绝审计。
     */
    callerRelationOf(agent, caller) {
        const direct = this.ctx.agentRegistry.decideCallable(agent.id, caller);
        if (direct.allowed || !caller.onBehalfOfUser)
            return direct;
        return this.ctx.agentRegistry.decideCallable(agent.id, { ...caller, kind: 'human', userId: caller.onBehalfOfUser, refType: undefined, refId: undefined });
    }
    async governanceCheck(input) {
        const { agent } = input;
        // 1. 权限点：由 /api 路由 guarded('agent.a2a.invoke') 在 HTTP 边界强制（fail-closed），此处登记语义位。
        if (agent.status !== 'online')
            return { ok: false, code: 'TARGET_NOT_ONLINE', message: t('被调员工未上线（{status}），A2A 仅对 online 开放', { status: agent.status }) };
        // 1b. 调用方归属关系（A4）：权限点只说明「能发起协作」，不代表能点名任意员工——
        //     agent.a2a.invoke 在每个 Agent 凭证的默认 scopes 里，此前任一 Agent 凭证都能点名任意 online 员工。
        //     现要求调用方是目标员工的负责人 / 绑定用户 / 归属组织成员（向下共享）/ 管理员；
        //     非 Agent 本体的机器凭证（外部运行时等）持 agent.a2a.invoke 即管理员显式授权的调用通道，按被授权者放行。
        const relation = this.callerRelationOf(agent, input.caller);
        if (!relation.allowed) {
            this.ctx.platformBus.emit('audit.authz.denied', {
                actorId: input.caller.userId ?? input.caller.principalId,
                actorName: input.caller.name,
                point: `agent.invoke(owner:${agent.id})`,
                path: `agent:${agent.id}`,
                decisionId: relation.decisionId,
                decisionReasons: relation.decisionReasons,
            });
            return {
                ok: false,
                code: 'CALLER_NOT_AUTHORIZED',
                message: t('调用方与被调员工无归属关系（非负责人 / 绑定用户 / 归属组织成员 / 管理员），本次协作拒绝并留痕'),
                decisionId: relation.decisionId,
                decisionReasons: relation.decisionReasons,
            };
        }
        // 2. 在线 + 非冻结 + workforce permit 覆盖
        //    受管员工（workforce 绑定 active + 员工在岗 + 任用生效）permit 覆盖成立；
        //    绑定存在但失效（离岗/任用撤销/绑定停用）→ 拒绝（Q-22/D-4）；
        //    从未纳管的 legacy Agent 按 v1 语义放行，不因未纳管而阻断。
        if (this.ctx.agentRegistry.isFrozen(agent.id))
            return { ok: false, code: 'TARGET_FROZEN', message: t('被调员工已冻结（预算超限联动），暂不可承接协作任务') };
        // P2-01：workforceIdentity 已进 inject（此前缺失 → cordis Service 代理读未注入键即抛错，
        // 被 catch 吞掉按 legacy 放行，permit 覆盖实为空操作）。判定改用契约方法 inspectAgent——
        // 不触碰 resolver.store 内部结构（脆弱耦合），并区分「未纳管」与「已纳管但失效」。
        // 兜底口径：workforceIdentity 是声明依赖（inject + plugin.yaml），宿主缺提供者时本插件
        // 整体 INACTIVE（cordis 语义），不会走到这里；判定**抛错**则 fail-closed 拒绝——
        // 不允许把「治理判定失败」当成放行理由（P2-01 的根因正是异常被吞后按 legacy 放行）。
        const resolver = this.ctx.workforceIdentity;
        let state;
        try {
            state = await resolver.inspectAgent(agent.id);
        }
        catch (error) {
            this.ctx.audit.fire({
                severity: 'warning',
                title: t('workforce permit 覆盖判定失败：{agent}', { agent: agent.slug }),
                message: error instanceof Error ? error.message : String(error),
                resourceType: 'agent',
                resourceId: agent.id,
            });
            return {
                ok: false,
                code: 'PERMIT_NOT_EFFECTIVE',
                message: t('无法确认被调员工的 permit 覆盖状态（判定异常），按 fail-closed 拒绝本次协作'),
            };
        }
        if (state.bound && !state.permitEffective) {
            const reason = state.reason === 'EMPLOYEE_NOT_ACTIVE'
                ? t('员工已离岗/停职（{employeeId}）', { employeeId: state.employeeId ?? '' })
                : t('任用未生效（{employeeId}）', { employeeId: state.employeeId ?? '' });
            return {
                ok: false,
                code: 'PERMIT_NOT_EFFECTIVE',
                message: t('被调员工已绑定数字员工身份但 permit 未生效：{reason}，请先恢复员工在岗与任用后重试', { reason }),
            };
        }
        // 3. 密级天花板（越级走渠道锁死拒绝口径，契约 c1 语义）
        const ceiling = this.dataClassCeilingOf(agent.attrs);
        if (DATA_CLASS_RANK[input.dataClass] > DATA_CLASS_RANK[ceiling]) {
            return { ok: false, code: 'DATA_CLASS_EXCEEDED', message: t('数据密级越级：任务密级 {requested} 高于该员工天花板 {ceiling}（拒绝并留痕）', { requested: input.dataClass, ceiling }) };
        }
        // 4. 预算与配额（modelgw 预算熔断口径）
        try {
            const statuses = this.ctx.modelGateway.budgetStatusForSubject(`agent:${agent.id}`, agent.orgId);
            for (const item of statuses) {
                const breached = (item.daily?.breached || item.monthly?.breached);
                if (breached && item.budget.action === 'block') {
                    return { ok: false, code: 'BUDGET_EXCEEDED', message: t('被调员工预算熔断中（预算 {budget}），本次任务拒绝', { budget: item.budget.id }) };
                }
            }
        }
        catch { /* modelgw 预算面缺席：不阻断（模型调用侧仍有熔断兜底） */ }
        // 5. 敏感操作审批规则（命中 → auth_required 挂审批工单，而非直接拒绝）
        const approvalRequired = this.rules().all().some((rule) => {
            if (!rule.enabled)
                return false;
            if (rule.matchDataClassAtLeast && DATA_CLASS_RANK[input.dataClass] >= DATA_CLASS_RANK[rule.matchDataClassAtLeast])
                return true;
            if (rule.matchKeyword && input.message.includes(rule.matchKeyword))
                return true;
            return false;
        });
        return { ok: true, approvalRequired, relation: relation.relation ?? 'unknown', decisionId: relation.decisionId };
    }
    /**
     * 调用方自治级别判定：机器凭证绑定 Agent 时取其登记级别（contract-c3）；
     * 人类调用方映射 A1——协商矩阵下 A1 列语义恰好就是人类委派语义：
     * A0 目标 → 单轮问答、A1 目标 → 执行+人在环、A2 目标 → 执行事后报告、A3 目标 → 执行。
     */
    callerAutonomyOf(caller, verified) {
        if (caller.refType === 'agent' && caller.refId) {
            const agent = this.ctx.resourceCore.get('agent', caller.refId);
            if (agent)
                return this.autonomyOf(agent.attrs);
        }
        void verified;
        return 'A1';
    }
    // -- 任务面 ---------------------------------------------------------------
    resolveAgent(ref) {
        return this.ctx.resourceCore.get('agent', ref) ?? this.ctx.resourceCore.bySlug('agent', ref);
    }
    callerRefOf(exchange) {
        const info = exchange.principal;
        return info;
    }
    orgOf(caller, agent) {
        return (caller.userId ? this.ctx.iam.users().get(caller.userId)?.orgId : undefined) ?? agent.orgId ?? '';
    }
    subjectOf(caller) {
        return caller.refType === 'agent' && caller.refId
            ? `agent:${caller.refId}`
            : caller.userId ? `user:${caller.userId}` : `a2a:${caller.principalId}`;
    }
    appendHistory(task, entry) {
        const history = [...task.history, entry].slice(-200);
        return this.tasks().update(task.id, { history });
    }
    transition(taskId, state, reason) {
        const task = this.tasks().findOne((item) => item.taskId === taskId);
        if (!task)
            throw new Error(t('A2A 任务不存在：{id}', { id: taskId }));
        if (task.state === state && A2A_TERMINAL_STATES.includes(state))
            return task;
        const patch = { state, stateReason: reason };
        if (A2A_TERMINAL_STATES.includes(state))
            patch.finishedAt = new Date().toISOString();
        if (state === 'working' && !task.startedAt)
            patch.startedAt = new Date().toISOString();
        const updated = this.tasks().update(task.id, patch);
        this.appendHistory(updated, { at: new Date().toISOString(), from: 'system', type: 'status', state, note: reason });
        this.ctx.platformBus.emit('a2a.task.changed', { taskId, state, reason, contextId: updated.contextId, agentId: updated.agentId });
        return updated;
    }
    /**
     * message/send 主入口：创建或续答任务 → 治理检查五项 → 协商引擎 → 执行派发。
     * 返回任务快照（同步等待至终态或超时——长任务客户端经 tasks/get 或 SSE 续查）。
     */
    async sendMessage(input) {
        if (!input.message?.trim())
            throw new Error(t('message 必填（A2A 协作任务内容）'));
        const agent = this.resolveAgent(input.agentRef);
        if (!agent)
            throw new NotFoundError(t('Agent 不存在：{ref}', { ref: input.agentRef }));
        const requested = input.dataClass === 'public' || input.dataClass === 'secret' ? input.dataClass : 'internal';
        const caller = input.caller;
        const callerAutonomy = this.callerAutonomyOf(caller);
        const targetAutonomy = this.autonomyOf(agent.attrs);
        // 续答路径：input_required 任务的协商续轮 / 补充输入
        if (input.taskId) {
            const task = this.tasks().findOne((item) => item.taskId === input.taskId);
            if (!task)
                throw new NotFoundError(t('A2A 任务不存在：{id}', { id: input.taskId }));
            if (task.callerPrincipalId !== caller.principalId && !caller.permissions.includes('*')) {
                throw new Error(t('仅任务发起方可续答该任务'));
            }
            if (task.state !== 'input_required') {
                throw new Error(t('任务当前状态为 {state}，仅 input_required 可续答', { state: task.state }));
            }
            this.appendHistory(task, { at: new Date().toISOString(), from: 'caller', type: 'message', text: input.message });
            if (task.negotiation?.status === 'open')
                return this.advanceNegotiation(task, input.message, caller);
            // 非协商中断：补充输入后重新派发执行
            return this.dispatchTask(task, input.message);
        }
        // 新任务路径
        const governance = await this.governanceCheck({
            agent, dataClass: requested, message: input.message, callerAutonomy, caller,
        });
        if (!governance.ok) {
            const task = this.createTaskRecord({ caller, agent, message: input.message, dataClass: requested, callerAutonomy, targetAutonomy });
            this.transition(task.taskId, 'rejected', governance.message);
            this.auditTask(this.tasks().findOne((item) => item.taskId === task.taskId), 'a2a.task.rejected', 'denied', governance.decisionId ? `${governance.message} decisionId=${governance.decisionId} reasons=${(governance.decisionReasons ?? []).join(',')}` : governance.message);
            throw new GovernanceError(governance.code, governance.message, governance.decisionId ? { decisionId: governance.decisionId, decisionReasons: governance.decisionReasons ?? [] } : undefined);
        }
        // 协商引擎：A0-A3 矩阵仅约束「数字员工互调」（矩阵的行/列都是员工自治级别）；
        // 人类/外部服务调用方不进矩阵——按目标级别直判：A0 目标=单轮问答，A1+ 目标=A1 列语义
        // （A1→人在环执行、A2/A3→执行事后报告），执行深度始终受治理检查五项约束。
        const isAgentCaller = Boolean(caller.refType === 'agent' && caller.refId && this.ctx.resourceCore.get('agent', caller.refId));
        const mode = isAgentCaller
            ? negotiateMode(callerAutonomy, targetAutonomy)
            : (targetAutonomy === 'A0' ? 'single_turn' : negotiateMode('A1', targetAutonomy));
        if (mode === 'rejected') {
            // Q-10：mode 记录真实判定（rejected），不再兜底成 single_turn——按 mode 统计的消费方
            // （履约视图/审计归类/控制台筛选）不应把「矩阵拒绝」误计为「单轮问答」
            const task = this.createTaskRecord({ caller, agent, message: input.message, dataClass: requested, callerAutonomy, targetAutonomy, mode: 'rejected' });
            const reason = t('协商矩阵拒绝：调用方 {caller} × 被调方 {target} 不允许执行类交互（A0 提示型员工不可被驱动执行）', { caller: callerAutonomy, target: targetAutonomy });
            this.transition(task.taskId, 'rejected', reason);
            this.auditTask(this.tasks().findOne((item) => item.taskId === task.taskId), 'a2a.task.rejected', 'denied', reason);
            throw new GovernanceError('NEGOTIATION_REJECTED', reason);
        }
        const task = this.createTaskRecord({
            caller, agent, message: input.message, dataClass: requested, callerAutonomy, targetAutonomy, mode,
            // Q-21：调用方可指定协作链 ID（metadata.contextId），同链多 Task 才能被计量归集
            ...(input.contextId ? { contextId: input.contextId } : {}),
        });
        this.auditTask(task, 'a2a.task.accepted', 'ok', t('治理检查五项通过，协商引擎判定 {mode}', { mode }) + ` relation=${governance.relation} decisionId=${governance.decisionId}`);
        if (mode === 'single_turn')
            return this.runSingleTurn(this.tasks().findOne((item) => item.taskId === task.taskId));
        // 敏感操作审批规则命中（单轮问答不构成操作，豁免）：执行类/协商类任务一律先挂审批工单
        if (governance.approvalRequired) {
            return this.requestAuthorize(this.tasks().findOne((item) => item.taskId === task.taskId), t('命中敏感操作审批规则，人在环确认后恢复执行'));
        }
        if (mode === 'execute_confirm')
            return this.requestAuthorize(this.tasks().findOne((item) => item.taskId === task.taskId), t('协商矩阵要求人在环确认（{caller} × {target}）', { caller: callerAutonomy, target: targetAutonomy }));
        if (mode === 'negotiate') {
            const proposal = input.negotiation ?? { task: input.message };
            return this.startNegotiation(this.tasks().findOne((item) => item.taskId === task.taskId), proposal);
        }
        return this.dispatchTask(this.tasks().findOne((item) => item.taskId === task.taskId));
    }
    createTaskRecord(input) {
        const now = new Date().toISOString();
        return this.tasks().insert({
            id: newId('a2at'),
            taskId: newId('task'),
            // Q-21：调用方指定的协作链原样透传（计量按链归集的前提）；缺省仍由平台生成
            contextId: input.contextId?.trim() || newId('a2actx'),
            agentId: input.agent.id,
            agentSlug: input.agent.slug,
            callerPrincipalId: input.caller.principalId,
            ...(input.caller.userId ? { callerUserId: input.caller.userId } : {}),
            ...(input.caller.refType === 'agent' && input.caller.refId ? { callerAgentId: input.caller.refId } : {}),
            callerSubject: this.subjectOf(input.caller),
            callerAutonomy: input.callerAutonomy,
            targetAutonomy: input.targetAutonomy,
            mode: input.mode ?? 'single_turn',
            state: 'submitted',
            stateReason: t('任务受理（治理检查中）'),
            message: input.message,
            dataClass: input.dataClass,
            artifacts: [],
            history: [{ at: now, from: 'caller', type: 'message', text: input.message.slice(0, 2000) }],
            attempts: 0,
            // OBO 身份链（Q-6）：人类以代表身份发起时，act 链里的真实发起人随任务与审计留痕
            ...(input.caller.onBehalfOfUser ? { onBehalfUser: input.caller.onBehalfOfUser } : {}),
            ...(input.caller.oboActChain && input.caller.oboActChain.length > 0 ? { actChain: input.caller.oboActChain } : {}),
        });
    }
    /** 单轮问答（single_turn）：v1 平台代答语义，真实模型调用 + 零价快照计量（带协作链 contextId）。 */
    async runSingleTurn(task) {
        const agent = this.resolveAgent(task.agentId);
        if (!agent)
            return this.transition(task.taskId, 'failed', t('Agent 资产不存在'));
        const model = String(agent.attrs['model'] ?? '');
        if (!model) {
            this.transition(task.taskId, 'failed', t('Agent 未配置模型（model 属性为空），诚实降级'));
            return this.tasks().findOne((item) => item.taskId === task.taskId);
        }
        const systemPrompt = String(agent.attrs['systemPrompt'] ?? t('你是企业数字同事「{name}」。{description}', { name: agent.name, description: String(agent.attrs['description'] ?? '') }));
        this.transition(task.taskId, 'working', t('单轮问答执行中（平台代答）'));
        try {
            const org = (task.callerUserId ? this.ctx.iam.users().get(task.callerUserId)?.orgId : undefined) ?? agent.orgId ?? '';
            const result = await this.ctx.modelGateway.invoke({
                model,
                orgId: org,
                subject: task.callerSubject,
                dataClass: task.dataClass,
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: task.message },
                ],
            });
            const updated = this.tasks().update(task.id, {
                inputTokens: result.inputTokens,
                outputTokens: result.outputTokens,
                model: result.model,
                responseId: result.usageEventId,
            });
            this.completeTask(updated, result.content);
            this.emitInvoked(agent, result.model);
            return this.tasks().findOne((item) => item.taskId === task.taskId);
        }
        catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            this.transition(task.taskId, 'failed', reason);
            this.auditTask(this.tasks().findOne((item) => item.taskId === task.taskId), 'agent.a2a.invoke', 'error', reason);
            return this.tasks().findOne((item) => item.taskId === task.taskId);
        }
    }
    /** 执行派发：转译 UHP 调用（幂等键对齐 Task；只走事件总线）。 */
    dispatchTask(task, resumeMessage) {
        const agent = this.resolveAgent(task.agentId);
        if (!agent)
            return this.transition(task.taskId, 'failed', t('Agent 资产不存在'));
        const attempts = task.attempts + 1;
        this.tasks().update(task.id, { attempts });
        if (resumeMessage)
            this.tasks().update(task.id, { message: resumeMessage });
        this.transition(task.taskId, 'working', t('UHP 执行中（第 {n} 次派发）', { n: attempts }));
        this.ctx.platformBus.emit('a2a.task.dispatch', {
            taskId: task.taskId,
            contextId: task.contextId,
            agentId: task.agentId,
            harnessRef: String(agent.attrs['uhpHarnessRef'] ?? '') || undefined,
            input: resumeMessage ?? task.message,
            dataClass: task.dataClass,
            // 幂等键对齐（协作方案 §7.2）：a2a:<agentId>:<principal>:<taskId>:a<attempt>
            idempotencyKey: this.dispatchKey(task, attempts),
            sessionPolicy: String(agent.attrs['uhpSessionPolicy'] ?? 'task-bound') === 'employee-bound' ? 'employee-bound' : 'task-bound',
            callerPrincipalId: task.callerPrincipalId,
            // OBO 身份链（Q-6）：平台内部透传真实发起人，UHP 侧据此记审计（不采信任何外部自述）
            ...(task.onBehalfUser ? { onBehalfUser: task.onBehalfUser } : {}),
            ...(task.actChain?.length ? { actChain: task.actChain } : {}),
        });
        this.emitInvoked(agent, String(agent.attrs['model'] ?? ''));
        return this.tasks().findOne((item) => item.taskId === task.taskId);
    }
    /** A3×A3 协商：发起要约（round 1）。 */
    async startNegotiation(task, proposal) {
        const negotiation = { round: 1, maxRounds: NEGOTIATION_MAX_ROUNDS, status: 'open', offers: [{
                    round: 1, from: 'caller', proposal, at: new Date().toISOString(),
                }] };
        const withNegotiation = this.tasks().update(task.id, { negotiation });
        this.appendHistory(withNegotiation, { at: new Date().toISOString(), from: 'caller', type: 'offer', note: t('发起协商要约（第 1 轮）') });
        return this.evaluateNegotiation(this.tasks().findOne((item) => item.taskId === task.taskId));
    }
    /** 协商续轮：调用方对还价的回应。 */
    async advanceNegotiation(task, message, _caller) {
        void _caller;
        const negotiation = task.negotiation;
        if (negotiation.round >= negotiation.maxRounds) {
            this.tasks().update(task.id, { negotiation: { ...negotiation, status: 'expired' } });
            const reason = t('协商轮次超限（{max} 轮），任务拒绝', { max: negotiation.maxRounds });
            this.transition(task.taskId, 'rejected', reason);
            this.auditTask(this.tasks().findOne((item) => item.taskId === task.taskId), 'a2a.task.rejected', 'denied', reason);
            return this.tasks().findOne((item) => item.taskId === task.taskId);
        }
        const offers = [...negotiation.offers, { round: negotiation.round + 1, from: 'caller', proposal: message, at: new Date().toISOString() }];
        this.tasks().update(task.id, { negotiation: { ...negotiation, round: negotiation.round + 1, offers } });
        const updated = this.tasks().findOne((item) => item.taskId === task.taskId);
        this.appendHistory(updated, { at: new Date().toISOString(), from: 'caller', type: 'offer', note: t('协商回应（第 {n} 轮）', { n: negotiation.round + 1 }) });
        return this.evaluateNegotiation(this.tasks().findOne((item) => item.taskId === task.taskId));
    }
    /** 被调方评估当前要约：accept → 转执行；counter → input_required 挂起等调用方回应。 */
    async evaluateNegotiation(task) {
        const agent = this.resolveAgent(task.agentId);
        if (!agent)
            return this.transition(task.taskId, 'failed', t('Agent 资产不存在'));
        const model = String(agent.attrs['model'] ?? '');
        if (!model)
            return this.transition(task.taskId, 'failed', t('Agent 未配置模型（model 属性为空），协商无法评估'));
        const systemPrompt = String(agent.attrs['systemPrompt'] ?? t('你是企业数字同事「{name}」。{description}', { name: agent.name, description: String(agent.attrs['description'] ?? '') }));
        const negotiation = task.negotiation;
        const latestOffer = negotiation.offers.at(-1);
        this.transition(task.taskId, 'working', t('被调方评估协商要约（第 {n} 轮）', { n: negotiation.round }));
        let raw = '';
        try {
            const result = await this.ctx.modelGateway.invoke({
                model,
                orgId: agent.orgId ?? '',
                subject: `agent:${agent.id}`,
                dataClass: task.dataClass,
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: t('收到另一数字员工的协作要约（JSON）：{proposal}\n任务背景消息：{message}\n请评估你能否承接该任务边界、时限与交付格式。只回复 JSON：能承接 → {"decision":"accept","note":"…"}；需修订 → {"decision":"counter","proposal":{…修订要约…},"note":"…"}', { proposal: JSON.stringify(latestOffer.proposal).slice(0, 3000), message: task.message.slice(0, 1000) }) },
                ],
            });
            raw = result.content;
            this.tasks().update(task.id, { inputTokens: (task.inputTokens ?? 0) + result.inputTokens, outputTokens: (task.outputTokens ?? 0) + result.outputTokens, model: result.model });
        }
        catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            this.transition(task.taskId, 'failed', t('协商评估失败：{reason}', { reason }));
            return this.tasks().findOne((item) => item.taskId === task.taskId);
        }
        const decision = parseNegotiationDecision(raw);
        const current = this.tasks().findOne((item) => item.taskId === task.taskId);
        if (decision.decision === 'accept') {
            this.tasks().update(current.id, { negotiation: { ...(current.negotiation ?? negotiation), status: 'accepted' } });
            this.appendHistory(this.tasks().get(current.id), { at: new Date().toISOString(), from: 'target', type: 'offer', note: t('被调方接受要约：{note}', { note: decision.note ?? '-' }) });
            const accepted = this.tasks().findOne((item) => item.taskId === task.taskId);
            return this.dispatchTask(accepted);
        }
        const offers = [...(current.negotiation ?? negotiation).offers, { round: (current.negotiation ?? negotiation).round, from: 'target', proposal: decision.proposal ?? null, note: decision.note, at: new Date().toISOString() }];
        this.tasks().update(current.id, { state: 'input_required', stateReason: t('被调方还价（第 {n} 轮），等待调用方回应', { n: (current.negotiation ?? negotiation).round }), negotiation: { ...(current.negotiation ?? negotiation), offers } });
        this.appendHistory(this.tasks().get(current.id), { at: new Date().toISOString(), from: 'target', type: 'offer', note: t('还价：{note}', { note: decision.note ?? '-' }) });
        this.ctx.platformBus.emit('a2a.task.changed', { taskId: task.taskId, state: 'input_required', reason: t('协商还价'), contextId: task.contextId, agentId: task.agentId });
        return this.tasks().findOne((item) => item.taskId === task.taskId);
    }
    /** 人在环确认（execute_confirm / 审批规则命中）：auth_required + 审批中心工单。 */
    requestAuthorize(task, reason) {
        const approval = this.ctx.audit.createApproval({
            kind: 'a2a.task.authorize',
            riskLevel: 'medium',
            title: t('A2A 协作任务授权：{taskId}（{slug}）', { taskId: task.taskId, slug: task.agentSlug }),
            payload: {
                taskId: task.taskId,
                agentId: task.agentId,
                agentSlug: task.agentSlug,
                dataClass: task.dataClass,
                messagePreview: task.message.slice(0, 500),
                reason,
            },
            requesterId: task.callerUserId ?? task.callerPrincipalId,
            requesterName: task.callerSubject,
        });
        this.tasks().update(task.id, { approvalId: approval.id });
        this.transition(task.taskId, 'auth_required', reason);
        this.auditTask(this.tasks().findOne((item) => item.taskId === task.taskId), 'a2a.task.auth_required', 'ok', t('命中人在环确认，审批工单 {id}', { id: approval.id }));
        return this.tasks().findOne((item) => item.taskId === task.taskId);
    }
    /**
     * UHP 进度 → 状态机。
     *
     * P0（Q-1）纵深防御：progress 必须携带本任务**平台派发时产生的** responseId 才可推进状态。
     * 协议面已禁止外部注入 taskId、UHP 侧也只对平台派发记录发 progress；此处再加一道配对校验——
     * 即使前两层被绕过，非本任务派发产生的 responseId 也不会推进任务。
     */
    onProgress(payload) {
        if (!payload.taskId)
            return;
        const task = this.tasks().findOne((item) => item.taskId === payload.taskId);
        if (!task)
            return;
        if (payload.phase === 'started') {
            if (task.state !== 'working')
                this.transition(task.taskId, 'working', t('UHP 执行已启动'));
            if (payload.responseId)
                this.tasks().update(task.id, { responseId: payload.responseId });
            return;
        }
        // 终态类 progress 校验来源：任务必须已登记过派发 responseId，且与本次 progress 的 responseId 一致
        const bound = task.responseId;
        if (!bound || !payload.responseId || bound !== payload.responseId) {
            this.ctx.audit.record({
                type: 'authz', actorType: 'system', actorId: 'a2a-guard', actorName: t('A2A 来源校验'),
                action: 'a2a.task.progress_rejected', resourceType: 'agent', resourceId: task.agentId, resourceName: task.agentSlug,
                result: 'denied',
                detail: t('拒绝非本任务派发的执行进度（task={taskId} bound={bound} incoming={incoming} phase={phase}）——防任务劫持', {
                    taskId: task.taskId, bound: bound ?? '-', incoming: payload.responseId ?? '-', phase: payload.phase,
                }),
            });
            return;
        }
        if (payload.phase === 'completed') {
            const updated = this.tasks().update(task.id, {
                inputTokens: payload.inputTokens ?? task.inputTokens,
                outputTokens: payload.outputTokens ?? task.outputTokens,
                ...(payload.model ? { model: payload.model } : {}),
                ...(payload.responseId ? { responseId: payload.responseId } : {}),
            });
            this.completeTask(updated, payload.text ?? '');
            return;
        }
        if (payload.phase === 'failed') {
            this.transition(task.taskId, 'failed', payload.error ?? t('UHP 执行失败'));
            this.auditTask(this.tasks().findOne((item) => item.taskId === task.taskId), 'agent.a2a.invoke', 'error', payload.error ?? 'UHP failed');
            return;
        }
        if (payload.phase === 'canceled') {
            if (!A2A_TERMINAL_STATES.includes(task.state))
                this.transition(task.taskId, 'canceled', t('UHP 执行取消，结果不交付'));
        }
    }
    /** 任务完成收口：artifact 落账 + 零价快照计量（contextId 协作链归集）+ 审计。 */
    completeTask(task, text) {
        const artifact = {
            artifactId: newId('art'),
            name: 'reply.txt',
            mimeType: 'text/plain',
            kind: 'text',
            content: text,
            sizeBytes: Buffer.byteLength(text, 'utf8'),
        };
        this.tasks().update(task.id, { artifacts: [artifact] });
        this.transition(task.taskId, 'completed', t('任务完成（含交付物 {n} 项）', { n: 1 }));
        try {
            const agent = this.resolveAgent(task.agentId);
            const org = this.orgOf({ principalId: task.callerPrincipalId, userId: task.callerUserId }, agent ?? { orgId: '' });
            this.ctx.usage.record({
                ...nonbillableUsage({
                    org,
                    subject: task.callerSubject,
                    principal: org ? `org:${org}` : 'platform',
                    resource: `agent:${task.agentId}`,
                    // Q-20：落账键与执行层派发键同形（含 attempt）——重派发时两层同步计数，
                    // 不再出现「执行层计 2 次、协作链计量计 1 次」的口径裂口
                    idempotency_key: this.dispatchKey(task, task.attempts),
                }),
                meters: [
                    { key: 'calls', value: 1, unit: 'call' },
                    { key: 'input_tokens', value: task.inputTokens ?? 0, unit: 'token' },
                    { key: 'output_tokens', value: task.outputTokens ?? 0, unit: 'token' },
                ],
                // 协作链归集（C4）：同 contextId 多 Task 计量按链聚合
                contextId: task.contextId,
            });
        }
        catch (error) {
            // Q-20：计量失败不再静默吞没——落审计告警，使「任务完成但未入账」可被发现
            this.ctx.audit.fire({
                severity: 'warning',
                title: t('A2A 协作任务计量入账失败：{taskId}', { taskId: task.taskId }),
                message: error instanceof Error ? error.message : String(error),
                resourceType: 'agent',
                resourceId: task.agentId,
            });
        }
        this.auditTask(this.tasks().findOne((item) => item.taskId === task.taskId), 'agent.a2a.invoke', 'ok', t('UHP 任务完成：tokens {in}/{out}', { in: task.inputTokens ?? 0, out: task.outputTokens ?? 0 }));
    }
    /** 执行/计量共用的幂等键：a2a:<agentId>:<principal>:<taskId>:a<attempt>（两层同形，见 Q-20）。 */
    dispatchKey(task, attempt) {
        return `a2a:${task.agentId}:${task.callerPrincipalId}:${task.taskId}:a${Math.max(attempt, 1)}`;
    }
    emitInvoked(agent, model) {
        this.ctx.platformBus.emit(PlatformEvents.AgentA2aInvoked, {
            agentId: agent.id, slug: agent.slug, from: 'a2a-collab', model,
            autonomy: this.autonomyOf(agent.attrs), runtime: String(agent.attrs['runtime'] ?? 'dsh'),
        });
    }
    auditTask(task, action, result, detail) {
        this.ctx.audit.record({
            type: 'invoke',
            actorType: task.callerUserId ? 'human' : 'machine',
            actorId: task.onBehalfUser ?? task.callerSubject,
            actorName: task.onBehalfUser ?? task.callerSubject,
            action,
            resourceType: 'agent',
            resourceId: task.agentId,
            resourceName: task.agentSlug,
            result,
            detail: `task=${task.taskId} context=${task.contextId} state=${task.state} ${detail}`.trim(),
        });
    }
    // -- 查询 / 取消 / 验收 / 履约 / 巡检 ---------------------------------------
    /**
     * 任务视图（Q-5 正文脱敏）：治理读权限（a2a.directory.read）可见元数据，
     * 但任务正文（message / artifacts 内容 / 协商要约原文 / 历史流水）需
     * 发起方本人、验收员（a2a.task.accept）或平台管理员；否则标记 contentRedacted 并省略明文。
     */
    taskView(task, caller) {
        const privileged = !caller
            || caller.permissions.includes('*')
            || task.callerPrincipalId === caller.principalId
            || caller.permissions.includes('a2a.task.accept');
        if (privileged) {
            return {
                taskId: task.taskId, contextId: task.contextId, agentId: task.agentId, agentSlug: task.agentSlug,
                callerSubject: task.callerSubject, callerAutonomy: task.callerAutonomy, targetAutonomy: task.targetAutonomy,
                mode: task.mode, state: task.state, stateReason: task.stateReason, message: task.message,
                dataClass: task.dataClass, negotiation: task.negotiation, artifacts: task.artifacts, history: task.history,
                responseId: task.responseId, attempts: task.attempts, inputTokens: task.inputTokens, outputTokens: task.outputTokens,
                model: task.model, approvalId: task.approvalId, acceptance: task.acceptance,
                ...(task.onBehalfUser ? { onBehalfUser: task.onBehalfUser } : {}),
                createdAt: task.createdAt, startedAt: task.startedAt, finishedAt: task.finishedAt,
            };
        }
        return {
            taskId: task.taskId, contextId: task.contextId, agentId: task.agentId, agentSlug: task.agentSlug,
            callerSubject: task.callerSubject, callerAutonomy: task.callerAutonomy, targetAutonomy: task.targetAutonomy,
            mode: task.mode, state: task.state, stateReason: task.stateReason, dataClass: task.dataClass,
            contentRedacted: true,
            redactionHint: t('正文已按权限脱敏（需任务发起方、验收员或平台管理员权限查看任务正文与交付物）'),
            // 协商与历史仅保留状态骨架，不含要约原文与流水文本
            negotiation: task.negotiation
                ? { round: task.negotiation.round, maxRounds: task.negotiation.maxRounds, status: task.negotiation.status, offers: [] }
                : undefined,
            artifacts: task.artifacts.map((artifact) => ({ ...artifact, content: undefined, redacted: true })),
            history: task.history.map((entry) => ({ ...entry, text: undefined })),
            responseId: task.responseId, attempts: task.attempts, inputTokens: task.inputTokens, outputTokens: task.outputTokens,
            model: task.model, approvalId: task.approvalId, acceptance: task.acceptance,
            ...(task.onBehalfUser ? { onBehalfUser: task.onBehalfUser } : {}),
            createdAt: task.createdAt, startedAt: task.startedAt, finishedAt: task.finishedAt,
        };
    }
    /**
     * 任务读取（治理视图）：发起方本人、`*` 或持 a2a.directory.read 者可见，但**正文按权限脱敏**（Q-5）。
     * 只读治理视图点不应等于「全平台任务明文正文读取权」——message/artifacts/协商原文/历史流水
     * 属业务正文，需发起方本人、验收员（a2a.task.accept）或平台管理员才可见。
     */
    getTask(caller, taskId) {
        const task = this.tasks().findOne((item) => item.taskId === taskId);
        if (!task)
            throw new NotFoundError(t('A2A 任务不存在：{id}', { id: taskId }));
        // 归属优先于组织收敛（P1-01）：任务发起方本人永远可读自己的任务——外部集成凭证
        // （refType=external）没有组织归属，组织判定对其恒为 false；若先判组织，归属短路
        // 永远不可达，第三方「派活 → tasks/get/list/cancel/SSE」闭环断裂。
        // 组织隔离（Q-4）只约束**非发起方**的治理读，不改变「发起方本人可见」的既有语义。
        const isOwner = task.callerPrincipalId === caller.principalId;
        if (!isOwner) {
            // 组织隔离（Q-4）：下级组织账号即便持治理读权限，也只能读本组织子树的资源
            if (!this.canSeeOrg(caller, task.agentId)) {
                throw new ForbiddenError(t('无权查看该任务（超出你的组织可见范围）'));
            }
            if (!caller.permissions.includes('*') && !caller.permissions.includes('a2a.directory.read')) {
                throw new ForbiddenError(t('无权查看该任务（仅发起方或治理视图持有者）'));
            }
        }
        return task;
    }
    /**
     * 组织可见性（R11 同口径）：`*` 全量；人类按自身 orgId 的子树；机器按其绑定 Agent 的 orgId 子树；
     * 无归属=fail-closed 空集。跨组织协作任务（调用方与被调方不同组织）以被调方员工的组织为判定面。
     */
    canSeeOrg(caller, targetAgentId) {
        if (caller.permissions.includes('*'))
            return true;
        let orgId = caller.userId ? this.ctx.iam.users().get(caller.userId)?.orgId : undefined;
        if (!orgId && caller.kind === 'machine' && caller.refType === 'agent' && caller.refId) {
            orgId = this.ctx.resourceCore.collection('agent').get(caller.refId)?.orgId;
        }
        if (!orgId)
            return false;
        const targetOrg = this.ctx.resourceCore.collection('agent').get(targetAgentId)?.orgId;
        if (!targetOrg)
            return true; // 无组织归属的资源（存量数据）不因组织过滤而消失
        return this.ctx.iam.orgSubtreeIds(orgId).includes(targetOrg);
    }
    /** 可见组织集合（供列表类治理视图统一过滤）。 */
    visibleOrgIds(caller) {
        if (caller.permissions.includes('*'))
            return null;
        let orgId = caller.userId ? this.ctx.iam.users().get(caller.userId)?.orgId : undefined;
        if (!orgId && caller.kind === 'machine' && caller.refType === 'agent' && caller.refId) {
            orgId = this.ctx.resourceCore.collection('agent').get(caller.refId)?.orgId;
        }
        if (!orgId)
            return new Set(); // fail-closed：无归属=空集
        return new Set(this.ctx.iam.orgSubtreeIds(orgId));
    }
    /** 任务写操作（取消/续答/验收回写）的严格所有权判定（Q-2）。 */
    assertTaskOwner(task, caller, action) {
        if (task.callerPrincipalId === caller.principalId || caller.permissions.includes('*'))
            return;
        throw new ForbiddenError(t('仅任务发起方可{action}该任务（治理读权限不含写语义）', { action }));
    }
    listTasks(filter, caller) {
        // 无 caller（平台内部治理调用）或 `*` → 不收敛；其余按「本人任务 ∪ 组织可见」过滤。
        const unrestricted = !caller || caller.permissions.includes('*');
        return this.tasks().all()
            .filter((task) => (filter.agentId ? task.agentId === filter.agentId : true))
            .filter((task) => (filter.contextId ? task.contextId === filter.contextId : true))
            .filter((task) => (filter.state ? task.state === filter.state : true))
            .filter((task) => (filter.callerPrincipalId ? task.callerPrincipalId === filter.callerPrincipalId : true))
            // 归属优先（P1-01）：发起方本人总能看到自己的任务；组织隔离（Q-4）只收敛非发起方的治理读。
            // 外部集成凭证（refType=external）无组织归属，若只按组织过滤，tasks/list 对其恒为空集。
            .filter((task) => {
            if (unrestricted)
                return true;
            if (task.callerPrincipalId === caller.principalId)
                return true;
            return this.canSeeOrg(caller, task.agentId);
        })
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
            .slice(0, Math.min(filter.limit ?? 100, 500));
    }
    /** 取消（写操作）：严格所有权判定——治理读权限点不含跨主体写语义（Q-2）。 */
    cancelTask(caller, taskId, reason) {
        const task = this.getTask(caller, taskId);
        this.assertTaskOwner(task, caller, '取消');
        if (A2A_TERMINAL_STATES.includes(task.state))
            throw new Error(t('任务已终态（{state}），不可取消', { state: task.state }));
        this.transition(taskId, 'canceled', reason || t('调用方主动取消'));
        this.ctx.platformBus.emit('a2a.task.cancel', { taskId, reason });
        this.auditTask(this.tasks().findOne((item) => item.taskId === taskId), 'a2a.task.canceled', 'ok', reason);
        return this.tasks().findOne((item) => item.taskId === taskId);
    }
    /**
     * 交付验收（人工）：Task completed ≠ 业务闭环，验收通过才归档（协作方案 §6.3 验收不轻信自报）。
     * 职责分离（Q-30）：发起人不可验收自己发起的任务——否则验收通过率可被自验收刷高。
     */
    acceptTask(actor, taskId, decision, reason) {
        const task = this.tasks().findOne((item) => item.taskId === taskId);
        if (!task)
            throw new NotFoundError(t('A2A 任务不存在：{id}', { id: taskId }));
        if (task.state !== 'completed')
            throw new Error(t('仅 completed 任务可验收（当前 {state}）——不轻信自报，未完成不进验收', { state: task.state }));
        if (!reason.trim())
            throw new Error(t('验收必须填写理由（护栏要求）'));
        if (task.callerUserId === actor.userId) {
            throw new ForbiddenError(t('职责分离：任务发起人不可验收自己发起的任务（请由其他验收人复核）'));
        }
        this.tasks().update(task.id, { acceptance: { status: decision, by: actor.userId, at: new Date().toISOString(), reason } });
        this.ctx.audit.record({
            type: 'change', actorType: 'human', actorId: actor.userId, actorName: actor.name,
            action: 'a2a.task.acceptance', resourceType: 'agent', resourceId: task.agentId, resourceName: task.agentSlug,
            result: 'ok', detail: `task=${taskId} decision=${decision} reason=${reason}`,
        });
        return this.tasks().findOne((item) => item.taskId === taskId);
    }
    /** 协作履约视图（接收数/完成率/耗时/中断次数/验收通过率）。 */
    fulfillment(caller) {
        const all = this.listTasks({}, caller);
        const byAgent = new Map();
        for (const task of all) {
            const list = byAgent.get(task.agentId) ?? [];
            list.push(task);
            byAgent.set(task.agentId, list);
        }
        const durations = (tasks) => tasks
            .filter((task) => task.startedAt && task.finishedAt)
            .map((task) => new Date(task.finishedAt).getTime() - new Date(task.startedAt).getTime())
            .sort((a, b) => a - b);
        const p95 = (values) => values.length === 0 ? 0 : values[Math.min(values.length - 1, Math.max(0, Math.ceil(values.length * 0.95) - 1))];
        return [...byAgent.entries()].map(([agentId, tasks]) => {
            const completed = tasks.filter((task) => task.state === 'completed');
            const accepted = tasks.filter((task) => task.acceptance?.status === 'accepted');
            const agent = this.ctx.resourceCore.get('agent', agentId);
            const avg = durations(tasks);
            return {
                agentId,
                agentSlug: agent?.slug ?? tasks[0]?.agentSlug ?? agentId,
                agentName: agent?.name ?? tasks[0]?.agentSlug ?? agentId,
                received: tasks.length,
                completed: completed.length,
                failed: tasks.filter((task) => task.state === 'failed').length,
                canceled: tasks.filter((task) => task.state === 'canceled').length,
                rejected: tasks.filter((task) => task.state === 'rejected').length,
                interrupted: tasks.filter((task) => task.state === 'input_required' || task.state === 'auth_required').length,
                acceptanceAccepted: accepted.length,
                acceptanceRejected: tasks.filter((task) => task.acceptance?.status === 'rejected').length,
                completionRate: tasks.length === 0 ? 0 : Math.round((completed.length / tasks.length) * 1000) / 1000,
                acceptancePassRate: completed.length === 0 ? 0 : Math.round((accepted.length / completed.length) * 1000) / 1000,
                avgDurationMs: avg.length === 0 ? 0 : Math.round(avg.reduce((sum, value) => sum + value, 0) / avg.length),
                p95DurationMs: p95(avg),
                inputTokens: tasks.reduce((sum, task) => sum + (task.inputTokens ?? 0), 0),
                outputTokens: tasks.reduce((sum, task) => sum + (task.outputTokens ?? 0), 0),
            };
        }).sort((a, b) => b.received - a.received);
    }
    /** 声明-授权一致性巡检（能力漂移治理）：卡片声明 ∩ 授权集 vs harness 自报/注册表。 */
    runPatrol(actor) {
        const findings = [];
        const online = this.ctx.resourceCore.list('agent').filter((item) => item.status === 'online');
        for (const agent of online) {
            const issues = [];
            const attrs = agent.attrs;
            // ① 技能声明漂移：attrs.skills 引用了非 published 的 Skill（下架/弃用未同步）
            const slugs = Array.isArray(attrs['skills']) ? attrs['skills'].map(String) : [];
            for (const slug of slugs) {
                const skill = this.ctx.skillHub.skills().find((item) => item.slug === slug)[0];
                if (!skill || skill.status !== 'published')
                    issues.push(t('声明漂移：引用的 Skill「{slug}」已不在架（发布状态 {status}），卡片不会投影（声明≤授权已兜底），请清理 attrs.skills', { slug, status: skill?.status ?? '不存在' }));
            }
            // ② MCP 权限组漂移：引用的权限组已删除
            for (const group of this.ctx.mcpRegistry.permGroups().all()) {
                void group;
            }
            const groupSubjects = this.ctx.mcpRegistry.permGroups().all().filter((group) => group.subjects.some((subject) => subject.type === 'agent' && subject.id === agent.id));
            for (const permGroupId of Array.isArray(attrs['mcpPermGroupIds']) ? attrs['mcpPermGroupIds'].map(String) : []) {
                if (!this.ctx.mcpRegistry.permGroups().get(permGroupId))
                    issues.push(t('授权漂移：登记的 MCP 权限组 {id} 已不存在，请清理 mcpPermGroupIds', { id: permGroupId }));
            }
            // ③ harness 注册表漂移：uhpHarnessRef 指向缺失/停用/模型离线（uhpGateway 已进 inject——
            //    只读治理探测，任务协作状态流仍只走总线；纪律例外已在 contract-c3 v2 发布说明登记）
            const harnessRef = String(attrs['uhpHarnessRef'] ?? '').trim();
            if (harnessRef) {
                const harness = this.ctx.uhpGateway.harnesses().get(harnessRef);
                if (!harness)
                    issues.push(t('harness 漂移：uhpHarnessRef 指向的 {id} 不存在，执行将诚实失败', { id: harnessRef }));
                else if (!harness.enabled)
                    issues.push(t('harness 漂移：{id} 已停用', { id: harnessRef }));
                else {
                    const model = this.ctx.modelGateway.models().find((item) => item.slug === harness.model)[0];
                    if (!model || model.status !== 'online')
                        issues.push(t('harness 漂移：{id} 绑定模型 {model} 不在线', { id: harnessRef, model: harness.model }));
                }
            }
            // ④ 天花板一致性：A2A 天花板不得高于 modelgw 渠道可达口径的机密级映射（D14 显式映射提示）
            if (attrs['a2aDataClassCeiling'] === 'secret' && String(attrs['dataClass'] ?? '') === 'secret') {
                issues.push(t('密级口径提示：A2A 天花板=secret 且业务密级=secret（绝密禁止 Agent 处理口径），执行面将按渠道锁死拒绝——请确认口径'));
            }
            if (issues.length > 0) {
                findings.push({ agentId: agent.id, agentName: agent.name, findings: issues });
                this.ctx.audit.fire({
                    severity: 'warning',
                    title: t('数字员工「{name}」声明-授权一致性巡检发现 {n} 项漂移', { name: agent.name, n: issues.length }),
                    message: issues.join('；'),
                    resourceType: 'agent',
                    resourceId: agent.id,
                });
            }
            void groupSubjects;
        }
        const report = {
            id: newId('a2ap'),
            at: new Date().toISOString(),
            actor,
            checkedAgents: online.length,
            driftAgents: findings.length,
            findings,
        };
        this.patrols().insert(report);
        this.ctx.audit.record({
            type: 'change', actorType: 'system', actorId: 'a2a-patrol', actorName: 'A2A 一致性巡检',
            action: 'a2a.patrol.run', resourceType: 'platform', resourceId: 'a2a', resourceName: t('协作平面'),
            result: 'ok', detail: t('巡检 {checked} 名在线员工，{drift} 名存在漂移', { checked: online.length, drift: findings.length }),
        });
        return report;
    }
    /** 恢复执行（审批通过执行器回调）：auth_required → submitted → 派发（幂等防重由 attempts 键保证）。 */
    resumeFromApproval(taskId) {
        const task = this.tasks().findOne((item) => item.taskId === taskId);
        if (!task || task.state !== 'auth_required')
            return;
        this.dispatchTask(task);
    }
}
export class NotFoundError extends Error {
}
export class ForbiddenError extends Error {
}
export class GovernanceError extends Error {
    code;
    /** 关系裁决编号与原因（CALLER_NOT_AUTHORIZED 时存在），随 JSON-RPC error.data 回显供调用方留痕。 */
    decision;
    constructor(code, message, decision) {
        super(message);
        this.code = code;
        this.decision = decision;
    }
}
export const name = 'a2a';
// uhpGateway：声明-授权一致性巡检对 harness 注册表的只读治理探测（cordis inject 强制显式声明；
// 仅读注册表，任务协作状态流仍只走 ctx.platformBus——纪律例外已在 contract-c3 v2 发布说明登记）。
// workforceIdentity：治理检查第 2 项 permit 覆盖的**唯一**判定来源（P2-01：此前漏声明导致
// Service 代理读未注入键抛错、异常被 catch 吞掉按 legacy 放行，治理第 2 项实为空操作）。
export const inject = ['opsStorage', 'platformBus', 'httpServer', 'resourceCore', 'authn', 'iam', 'audit', 'usage', 'modelGateway', 'skillHub', 'mcpRegistry', 'agentRegistry', 'uhpGateway', 'workforceIdentity'];
export function apply(ctx) {
    const collab = new A2aCollabService(ctx);
    const gate = createRestGate(ctx);
    // 命名约定：http 别名让 contract-lint 的路由字面量扫描器识别 http.register 声明面
    const http = ctx.httpServer;
    // 启动期向 iam 的 PermissionCatalog 幂等补录 A2A 权限点（先例：plugin-agent exec.read/exec.write 补录）
    for (const entry of [
        { point: 'a2a.directory.read', label: '读取 A2A 协作目录与任务治理视图', group: 'A2A 协作' },
        { point: 'a2a.task.accept', label: 'A2A 协作任务交付验收', group: 'A2A 协作' },
        { point: 'a2a.admin', label: '管理 A2A 审批规则与一致性巡检', group: 'A2A 协作' },
    ]) {
        if (!PermissionCatalog.some((item) => item.point === entry.point))
            PermissionCatalog.push(entry);
    }
    // -- Agent Card 发现（A2A 规范 well-known；裸体 JSON——外部通用解析器可直接消费，见 Q-31） ----
    const sendRawJson = (exchange, payload) => {
        if (exchange.res.headersSent)
            return;
        exchange.res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        exchange.res.end(JSON.stringify(payload));
    };
    const wellKnownCard = (exchange, slug) => {
        const agent = collab.resolveAgent(slug);
        if (!agent || agent.status !== 'online') {
            exchange.fail(404, 'NOT_FOUND', t('数字员工不存在或未上线：{slug}', { slug }));
            return;
        }
        // A2A 规范要求 well-known 返回裸卡片体（此前包在平台 {ok,data} 信封里，外部解析器无法直接消费）
        sendRawJson(exchange, collab.cardFor(agent));
    };
    http.register('GET', '/.well-known/agent-card.json', (exchange) => {
        sendRawJson(exchange, collab.platformCard());
    });
    http.register('GET', '/.well-known/agents/:slug/agent-card.json', (exchange) => {
        wellKnownCard(exchange, exchange.params['slug'] ?? '');
    });
    // -- 目录检索（跨运行时发现，权限点 a2a.directory.read） -----------------------------------
    gate.guarded('GET', '/api/a2a/directory', 'a2a.directory.read', (exchange) => {
        const caller = gate.caller(exchange);
        return {
            agents: collab.directory({
                skill: exchange.query.get('skill') ?? undefined,
                q: exchange.query.get('q') ?? undefined,
                runtime: exchange.query.get('runtime') ?? undefined,
                autonomy: exchange.query.get('autonomy') ?? undefined,
                dataClass: exchange.query.get('dataClass') ?? undefined,
                category: exchange.query.get('category') ?? undefined,
            }, caller),
        };
    });
    // -- A2A 主端点（JSON-RPC 2.0；复用 v1 权限点 agent.a2a.invoke） ---------------------------
    const jsonRpcError = (exchange, id, code, message, data) => {
        exchange.ok({ jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data ? { data } : {}) } });
    };
    gate.guarded('POST', '/api/agents/:slug/a2a', 'agent.a2a.invoke', async (exchange) => {
        const body = gate.body(exchange);
        const id = body.id ?? null;
        const method = String(body.method ?? '');
        const params = (body.params ?? {});
        const caller = gate.caller(exchange);
        const extractText = () => {
            if (typeof params.message === 'string')
                return params.message;
            if (typeof params.message?.text === 'string')
                return params.message.text;
            const parts = params.message?.parts ?? [];
            return parts.map((part) => part.text ?? '').filter(Boolean).join('\n');
        };
        const metadata = params.metadata ?? {};
        // OBO 身份链（Q-6）：令牌 act 链里含人类（OBO 令牌）时，真实发起人写入任务与审计——
        // 身份一律取自令牌解析结果，禁止从 metadata 自述（与 NAS X-On-Behalf-User 红线同纪律）。
        const obo = actChainOf(ctx, exchange);
        const effectiveCaller = obo ? { ...caller, onBehalfOfUser: obo.principalId, oboActChain: obo.actChain } : caller;
        try {
            if (method === 'message/send' || method === 'message/stream') {
                const task = await collab.sendMessage({
                    caller: effectiveCaller,
                    agentRef: exchange.params['slug'] ?? '',
                    message: extractText(),
                    ...(typeof metadata['dataClass'] === 'string' ? { dataClass: metadata['dataClass'] } : {}),
                    ...(typeof metadata['contextId'] === 'string' ? { contextId: metadata['contextId'] } : {}),
                    ...(typeof metadata['taskId'] === 'string' ? { taskId: metadata['taskId'] } : {}),
                    negotiation: metadata['negotiation'],
                });
                // Q-8 协议同构：message/send 与 message/stream 均返回 JSON-RPC 信封中的 Task；
                // 流式进度由专用 SSE 端点承载（/v1/a2a/tasks/:taskId/events，Agent Card 已声明）——
                // 同一端点不再返回裸 SSE，外部客户端无需为同一 URL 写两套解析分支。
                // 同步等待至终态或超时（长任务客户端经 tasks/get / SSE 续查）
                const settled = await waitForTerminal(collab, task.taskId, Number(process.env.A2A_SYNC_WAIT_MS ?? 12000));
                return { jsonrpc: '2.0', id, result: { task: collab.taskView(settled, caller) } };
            }
            if (method === 'tasks/get') {
                const task = collab.getTask(caller, String(params.taskId ?? ''));
                return { jsonrpc: '2.0', id, result: { task: collab.taskView(task, caller) } };
            }
            if (method === 'tasks/list') {
                const tasks = collab.listTasks({
                    ...(typeof metadata['agentId'] === 'string' ? { agentId: metadata['agentId'] } : {}),
                    ...(typeof params.contextId === 'string' ? { contextId: params.contextId } : {}),
                    ...(typeof params.state === 'string' ? { state: params.state } : {}),
                    callerPrincipalId: caller.permissions.includes('*') || caller.permissions.includes('a2a.directory.read') ? undefined : caller.principalId,
                    limit: typeof params.limit === 'number' ? params.limit : 50,
                }, effectiveCaller);
                return { jsonrpc: '2.0', id, result: { tasks: tasks.map((task) => collab.taskView(task, caller)) } };
            }
            if (method === 'tasks/cancel') {
                const task = collab.cancelTask(caller, String(params.taskId ?? ''), String(params.reason ?? ''));
                return { jsonrpc: '2.0', id, result: { task: collab.taskView(task, caller) } };
            }
            jsonRpcError(exchange, id, -32601, t('未知 A2A 方法：{method}（支持 message/send·stream、tasks/get·list·cancel）', { method }));
        }
        catch (error) {
            if (error instanceof NotFoundError)
                return jsonRpcError(exchange, id, -32001, error.message);
            if (error instanceof GovernanceError)
                return jsonRpcError(exchange, id, -32002, error.message, { code: error.code, ...(error.decision ?? {}) });
            // 归属/写闸门拒绝用保留码 -32003（与参数错误 -32000 区分，便于客户端与审计分流）
            if (error instanceof ForbiddenError)
                return jsonRpcError(exchange, id, -32003, error.message, { code: 'FORBIDDEN' });
            return jsonRpcError(exchange, id, -32000, error instanceof Error ? error.message : String(error));
        }
    });
    // -- 任务流式事件（SSE；/v1 协议面自校验 ?token=，EventSource 无法带 Bearer） ----------------
    http.register('GET', '/v1/a2a/tasks/:taskId/events', (exchange) => {
        const token = exchange.query.get('token') ?? '';
        if (!token) {
            ctx.platformBus.emit('audit.authz.denied', { actorId: '(anon)', actorName: t('匿名请求'), point: 'a2a.task.events', path: exchange.path, detail: t('缺少 token 参数') });
            exchange.fail(401, 'UNAUTHORIZED', t('缺少 token 参数（SSE 端点自校验，fail-closed）'));
            return;
        }
        let verified;
        try {
            verified = ctx.authn.verify(token);
        }
        catch (error) {
            // Q-28：令牌非法/过期映射 401（与 /api 域鉴权口径一致），不再混入 400 参数错误；拒绝路径留痕（Q-27）
            ctx.platformBus.emit('audit.authz.denied', { actorId: '(anon)', actorName: t('匿名请求'), point: 'a2a.task.events', path: exchange.path, detail: t('令牌校验失败') });
            exchange.fail(401, 'TOKEN_INVALID', error instanceof Error ? error.message : String(error));
            return;
        }
        try {
            if (!verified.scopes.includes('agent.a2a.invoke') && !verified.scopes.includes('*') && !verified.scopes.includes('a2a.directory.read')) {
                ctx.platformBus.emit('audit.authz.denied', { actorId: verified.principal.id, actorName: verified.principal.name, point: 'a2a.task.events', path: exchange.path });
                exchange.fail(403, 'FORBIDDEN', t('缺少权限点 agent.a2a.invoke / a2a.directory.read'));
                return;
            }
            const caller = {
                kind: verified.principal.type, principalId: verified.principal.id, name: verified.principal.name,
                permissions: verified.scopes,
                ...(verified.principal.refType ? { refType: verified.principal.refType } : {}),
                ...(verified.principal.refId ? { refId: verified.principal.refId } : {}),
            };
            const task = collab.getTask(caller, exchange.params['taskId'] ?? '');
            streamTaskEvents(exchange, ctx, collab, task.taskId, caller);
        }
        catch (error) {
            // Q-28：语义分流——不存在 404 / 无权 403 / 其余 400
            if (error instanceof NotFoundError) {
                exchange.fail(404, 'NOT_FOUND', error.message);
                return;
            }
            if (error instanceof ForbiddenError) {
                exchange.fail(403, 'FORBIDDEN', error.message);
                return;
            }
            exchange.fail(400, 'BAD_REQUEST', error instanceof Error ? error.message : String(error));
        }
    });
    // -- 治理视图 REST（console 数据源；目录读权限即可读，验收单列权限点） ------------------------
    gate.guarded('GET', '/api/a2a/tasks', 'a2a.directory.read', (exchange) => {
        const caller = gate.caller(exchange);
        return {
            tasks: collab.listTasks({
                agentId: exchange.query.get('agentId') ?? undefined,
                contextId: exchange.query.get('contextId') ?? undefined,
                state: exchange.query.get('state') ?? undefined,
                limit: Number(exchange.query.get('limit') ?? 100) || 100,
            }, caller).map((task) => collab.taskView(task, caller)),
        };
    });
    gate.guarded('GET', '/api/a2a/tasks/:taskId', 'a2a.directory.read', (exchange) => {
        const caller = gate.caller(exchange);
        // Q-29：REST 详情与 RPC tasks/get 同一实现（getTask），消除两套归属口径
        try {
            return { task: collab.taskView(collab.getTask(caller, exchange.params['taskId'] ?? ''), caller) };
        }
        catch (error) {
            if (error instanceof NotFoundError) {
                exchange.fail(404, 'NOT_FOUND', error.message);
                return;
            }
            if (error instanceof ForbiddenError) {
                exchange.fail(403, 'FORBIDDEN', error.message);
                return;
            }
            throw error;
        }
    });
    gate.guarded('POST', '/api/a2a/tasks/:taskId/acceptance', 'a2a.task.accept', (exchange) => {
        const input = gate.body(exchange);
        const info = gate.caller(exchange);
        if (info.kind !== 'human' || !info.userId) {
            exchange.fail(403, 'FORBIDDEN', t('交付验收仅限人类用户（验收不轻信自报，人在环收口）'));
            return;
        }
        const decision = input.decision === 'rejected' ? 'rejected' : input.decision === 'accepted' ? 'accepted' : '';
        if (!decision) {
            exchange.fail(400, 'BAD_REQUEST', t('decision 必须为 accepted / rejected'));
            return;
        }
        try {
            const task = collab.acceptTask({ userId: info.userId, name: info.name }, exchange.params['taskId'] ?? '', decision, String(input.reason ?? ''));
            return { task: collab.taskView(task, info) };
        }
        catch (error) {
            if (error instanceof ForbiddenError) {
                exchange.fail(403, 'FORBIDDEN', error.message);
                return;
            }
            throw error;
        }
    });
    gate.guarded('GET', '/api/a2a/fulfillment', 'a2a.directory.read', (exchange) => ({ fulfillment: collab.fulfillment(gate.caller(exchange)) }));
    // -- 审批规则与巡检（a2a.admin） ----------------------------------------------------------
    gate.guarded('GET', '/api/a2a/rules', 'a2a.directory.read', () => ({ rules: collab.rules().all() }));
    gate.guarded('POST', '/api/a2a/rules', 'a2a.admin', (exchange) => {
        const input = gate.body(exchange);
        if (!input.name?.trim())
            throw new Error(t('规则名称必填'));
        if (!input.matchDataClassAtLeast && !input.matchKeyword)
            throw new Error(t('至少配置一个匹配条件（matchDataClassAtLeast / matchKeyword）'));
        if (input.matchDataClassAtLeast && input.matchDataClassAtLeast !== 'internal' && input.matchDataClassAtLeast !== 'secret') {
            throw new Error(t('matchDataClassAtLeast 仅支持 internal / secret'));
        }
        const rule = collab.rules().insert({
            id: newId('a2ar'),
            name: input.name,
            ...(input.matchDataClassAtLeast ? { matchDataClassAtLeast: input.matchDataClassAtLeast } : {}),
            ...(input.matchKeyword ? { matchKeyword: input.matchKeyword } : {}),
            enabled: input.enabled ?? true,
            createdBy: gate.actorOf(exchange),
        });
        gate.changeLog(exchange, 'a2a.rule.create', 'a2a_rule', rule.id, rule.name);
        return { rule };
    });
    gate.guarded('DELETE', '/api/a2a/rules/:id', 'a2a.admin', (exchange) => {
        const removed = collab.rules().remove(exchange.params['id'] ?? '');
        if (!removed) {
            exchange.fail(404, 'NOT_FOUND', t('规则不存在：{id}', { id: exchange.params['id'] ?? '' }));
            return;
        }
        gate.changeLog(exchange, 'a2a.rule.delete', 'a2a_rule', exchange.params['id'] ?? '', exchange.params['id'] ?? '');
        return { deleted: true };
    });
    gate.guarded('POST', '/api/a2a/patrol/run', 'a2a.admin', (exchange) => {
        const report = collab.runPatrol(gate.actorOf(exchange));
        return { report };
    });
    gate.guarded('GET', '/api/a2a/patrols', 'a2a.directory.read', (exchange) => ({
        patrols: collab.patrols().all().sort((a, b) => b.at.localeCompare(a.at)).slice(0, Math.min(Number(exchange.query.get('limit') ?? 20) || 20, 100)),
    }));
    // -- 审批执行器：a2a.task.authorize 通过 → 恢复执行（幂等防重） ------------------------------
    ctx.effect(() => ctx.audit.registerExecutor('a2a.task.authorize', async (payload) => {
        collab.resumeFromApproval(String(payload.taskId ?? ''));
        return { resumed: true };
    }));
    // -- 例行一致性巡检（能力漂移治理；A2A_PATROL_INTERVAL_MINUTES，默认 60，0=关闭） -------------
    const intervalMinutes = Number(process.env.A2A_PATROL_INTERVAL_MINUTES ?? 60);
    if (Number.isFinite(intervalMinutes) && intervalMinutes > 0) {
        const first = setTimeout(() => {
            try {
                collab.runPatrol('system-routine');
            }
            catch (error) {
                ctx.logger('a2a').warn('例行一致性巡检失败', error);
            }
        }, 60_000);
        first.unref?.();
        const timer = setInterval(() => {
            try {
                collab.runPatrol('system-routine');
            }
            catch (error) {
                ctx.logger('a2a').warn('例行一致性巡检失败', error);
            }
        }, intervalMinutes * 60_000);
        timer.unref?.();
        ctx.effect(() => () => {
            clearTimeout(first);
            clearInterval(timer);
        });
    }
}
// ---------------------------------------------------------------------------
// 共用工具（同步等待 + SSE 流）
// ---------------------------------------------------------------------------
/**
 * OBO 身份链解析（Q-6）：令牌 act 链中含 type=human 的条目即为「代表该人类行事」——
 * 返回真实发起人 principalId 与完整链，供任务记录/审计/dispatch 透传；非 OBO 令牌返回 undefined。
 * MCP 治理（契约 §2/§4，2026-10-22）：与 platform-core humanDelegatorOf 语义对齐——链首
 * （数组首位，issueOnBehalfOf 语义「父链+父主体」的发起人）human 条目即真实发起人；身份事实
 * 只取令牌解析结果（自校验 verify），禁止从请求参数/header 声明。对外行为不变。
 */
function actChainOf(ctx, exchange) {
    const header = String(exchange.headers['authorization'] ?? '');
    const token = header.startsWith('Bearer ') ? header.slice(7) : header;
    if (!token)
        return undefined;
    try {
        const verified = ctx.authn.verify(token);
        const human = verified.actChain.find((entry) => entry.type === 'human');
        if (!human)
            return undefined;
        return {
            principalId: human.principalId,
            actChain: verified.actChain.map((entry) => ({ principalId: entry.principalId, name: entry.name, type: entry.type })),
        };
    }
    catch {
        return undefined; // 令牌已由鉴权中间件校验过；此处仅取身份，不重复报错
    }
}
async function waitForTerminal(collab, taskId, timeoutMs) {
    const deadline = Date.now() + Math.max(timeoutMs, 0);
    for (;;) {
        const task = collab.tasks().findOne((item) => item.taskId === taskId);
        if (!task)
            throw new Error(t('A2A 任务不存在：{id}', { id: taskId }));
        if (A2A_TERMINAL_STATES.includes(task.state) || Date.now() >= deadline)
            return task;
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
}
/** SSE：历史回放 + 订阅 a2a.task.changed / a2a.task.progress 至终态。 */
function streamTaskEvents(exchange, ctx, collab, taskId, caller) {
    const task = collab.tasks().findOne((item) => item.taskId === taskId);
    if (!task) {
        exchange.fail(404, 'NOT_FOUND', t('A2A 任务不存在：{id}', { id: taskId }));
        return;
    }
    const res = exchange.res;
    if (res.headersSent)
        return;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write('retry: 5000\n\n');
    const send = (event, data) => {
        if (!res.writableEnded)
            res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    send('task.snapshot', collab.taskView(collab.tasks().findOne((item) => item.taskId === taskId), caller));
    if (A2A_TERMINAL_STATES.includes(task.state)) {
        send('task.terminal', { taskId, state: task.state });
        res.end();
        return;
    }
    const onProgress = ctx.platformBus.on('a2a.task.progress', (payload) => {
        const p = payload;
        if (p.taskId !== taskId)
            return;
        send('task.progress', p);
        if (p.phase === 'completed' || p.phase === 'failed' || p.phase === 'canceled') {
            const latest = collab.tasks().findOne((item) => item.taskId === taskId);
            if (latest)
                send('task.snapshot', collab.taskView(latest, caller));
            send('task.terminal', { taskId, state: latest?.state ?? p.phase });
            cleanup();
            res.end();
        }
    });
    const onChanged = ctx.platformBus.on('a2a.task.changed', (payload) => {
        const p = payload;
        if (p.taskId !== taskId)
            return;
        const latest = collab.tasks().findOne((item) => item.taskId === taskId);
        if (latest)
            send('task.snapshot', collab.taskView(latest, caller));
        if (A2A_TERMINAL_STATES.includes(p.state) || p.state === 'input_required' || p.state === 'auth_required') {
            send('task.terminal', { taskId, state: p.state });
            cleanup();
            res.end();
        }
    });
    const heartbeat = setInterval(() => {
        if (!res.writableEnded)
            res.write(': ping\n\n');
    }, 15_000);
    heartbeat.unref?.();
    const cleanup = () => {
        clearInterval(heartbeat);
        onProgress();
        onChanged();
    };
    exchange.raw.on('close', cleanup);
}
