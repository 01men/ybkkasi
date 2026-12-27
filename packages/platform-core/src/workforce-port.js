import { Service } from '@deepseek-ai/cordis';
import { t } from "../../platform-i18n/src/index.js";
export const WORK_DATA_CLASS_ORDER = {
    public: 0,
    internal: 1,
    secret: 2,
    confidential: 3,
    topsecret: 4,
};
export const WORK_DENY_CODE_LABELS = {
    WORKFORCE_NOT_READY: '数字员工工作策略未就绪，工作路径不可用',
    EMPLOYEE_NOT_ACTIVE: '数字员工不在岗（停职或已离岗）',
    APPOINTMENT_NOT_EFFECTIVE: '任用未生效（资源授权准备未完成）',
    APPOINTMENT_EXPIRED: '任用已过期',
    PRINCIPAL_BINDING_MISMATCH: '调用主体与员工技术绑定不匹配',
    RUN_NOT_OWNED: '该 run 不归属当前调用主体',
    LEASE_STALE: '执行租约已过期或被更高版本取代',
    TOOL_NOT_GRANTED: '工具未列入本任用能力清单',
    ARGUMENT_SCOPE_DENIED: '参数超出任用边界（工厂/工单/目录等范围约束）',
    APPROVAL_REQUIRED: '该动作需要业务审批，请展示审批单并等待',
    BUDGET_EXCEEDED: '预算不足或预留失败',
    STEP_ARGUMENT_CONFLICT: '同一业务步骤键已绑定不同参数，冲突拒绝',
    OUTCOME_UNKNOWN: '外部结果不确定，请先查证核验，禁止自动重试写入',
    ARTIFACT_SCOPE_DENIED: '文件范围越界（仅允许受控 artifact 上传/读取）',
    RATE_LIMITED: '命中可重试流控，请按服务端重试策略退避',
    TOOL_UNKNOWN: '工具句柄无法解析到已登记资源',
    RISK_UNREGISTERED: '工具风险未登记生效，写能力须先经风险登记审批（V11）',
    WORKFORCE_DISABLED: '数字员工域对本组织处于灰度关闭',
    POLICY_INTERNAL_ERROR: '工作策略执行异常（fail-closed）',
};
/**
 * 登记器（platform-core 持有，装配早于一切业务插件）。
 * plugin-workforce 装配完成（迁移与各服务就绪）后调用 register()。
 */
export class WorkforcePolicyRegistry extends Service {
    static provide = 'workforcePolicy';
    provider = null;
    constructor(ctx) {
        super(ctx, 'workforcePolicy');
    }
    register(provider) {
        this.provider = provider;
        try {
            this.ctx.platformBus?.emit('workforce.port.ready', { at: new Date().toISOString() });
        }
        catch {
            // platformBus 未注入当前 fiber 时跳过通知（cordis 严格服务访问）
        }
    }
    /** 未登记返回 null：消费方据此走 legacy 或拒绝新工作路径（V29）。 */
    port() {
        return this.provider;
    }
    isReady() {
        return this.provider !== null;
    }
}
/**
 * 网关统一消费助手：
 *   - 端口未就绪或调用者缺失 → legacy（非受管路径继续原授权链）；
 *   - caller 命中受管员工 → 工作级校验；拒绝则 denied（fail-closed）；
 *   - 端口执行异常 → denied POLICY_INTERNAL_ERROR（不静默降级）。
 * 判定只依据可信 caller，与请求是否携带 work 引用无关（D.5 防绕行）。
 */
export async function gateManagedWork(registry, caller, query) {
    const port = registry?.port?.() ?? null;
    if (!port || !caller)
        return { mode: 'legacy' };
    let managed;
    try {
        managed = await port.resolveManagedEmployee(caller);
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { mode: 'denied', code: 'POLICY_INTERNAL_ERROR', message: t('工作策略反查失败（fail-closed）：{message}', { message }) };
    }
    if (!managed)
        return { mode: 'legacy' };
    try {
        const decision = await port.authorizeWorkAction(caller, query);
        return decision.allow ? { mode: 'managed', work: decision.work } : { mode: 'denied', code: decision.code, message: decision.message };
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { mode: 'denied', code: 'POLICY_INTERNAL_ERROR', message: t('工作策略校验异常（fail-closed）：{message}', { message }) };
    }
}
