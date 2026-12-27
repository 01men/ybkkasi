import { Service } from '@deepseek-ai/cordis';
import { appointmentInEffect } from "./domain.js";
export class IdentityResolverService extends Service {
    static provide = 'workforceIdentity';
    constructor(ctx) {
        super(ctx, 'workforceIdentity');
    }
    // -- 内部取用 -----------------------------------------------------------
    get store() {
        return this.ctx.workforceStore;
    }
    /** 同 Agent 的 active 绑定（一对一纪律兜底：多条时取最早 createdAt 一条，不以最新为准）。 */
    activeBindingByAgent(agentId) {
        return this.store.bindings
            .findWhere({ agentId, status: 'active' })
            .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))[0];
    }
    /** 当前生效任用：status=effective 且在有效期窗口内（appointmentInEffect fail-closed），按 version 降序取最新。 */
    latestEffectiveAppointment(employeeId) {
        return this.store.appointments
            .findWhere({ employeeId })
            .filter((appt) => appointmentInEffect(appt))
            .sort((a, b) => b.version - a.version)[0];
    }
    /** 绑定 → 完整受管身份：员工在岗 + 存在生效任用才返回非 null，否则 null（诚实缺位）。 */
    resolutionFor(binding) {
        const employee = this.store.employees.get(binding.employeeId);
        if (!employee || employee.status !== 'active')
            return null;
        const appointment = this.latestEffectiveAppointment(binding.employeeId);
        if (!appointment)
            return null;
        return { employee, binding, appointment };
    }
    // -- 契约实现 -----------------------------------------------------------
    async resolveByCaller(caller) {
        // human 一律 null：员工域没有「人是员工」的通道（§5，注释即契约语义）
        if (caller.kind !== 'machine')
            return null;
        if (caller.refType !== 'agent')
            return null;
        const refId = typeof caller.refId === 'string' ? caller.refId.trim() : '';
        if (refId === '')
            return null;
        const binding = this.activeBindingByAgent(refId);
        if (!binding)
            return null;
        return this.resolutionFor(binding);
    }
    async describeAgent(agentId) {
        const id = String(agentId ?? '').trim();
        if (id === '')
            return null;
        const binding = this.activeBindingByAgent(id);
        if (!binding)
            return null;
        const resolution = this.resolutionFor(binding);
        if (!resolution)
            return null;
        // 受管引用全部来自服务端回查事实（员工/绑定/任用），不回显任何请求自带字段
        return {
            employeeId: resolution.employee.id,
            agentId: binding.agentId,
            appointmentId: resolution.appointment.id,
            appointmentVersion: resolution.appointment.version,
            workOrgId: resolution.appointment.orgId,
            dataClass: resolution.appointment.dataClass,
        };
    }
    /**
     * 绑定态三段探测（协作面治理第 2 项，P2-01）：未纳管 / 已纳管但 permit 失效 / permit 生效。
     * describeAgent 的二分（null 或受管）无法区分前两种——协作面必须区分：
     * 「从未纳管」按 legacy 放行，「已纳管但离岗/无任用」必须 fail-closed 拒绝。
     */
    async inspectAgent(agentId) {
        const id = String(agentId ?? '').trim();
        if (id === '')
            return { agentId: id, bound: false, permitEffective: false };
        const binding = this.activeBindingByAgent(id);
        if (!binding)
            return { agentId: id, bound: false, permitEffective: false };
        const employee = this.store.employees.get(binding.employeeId);
        if (!employee || employee.status !== 'active') {
            return {
                agentId: id, bound: true, permitEffective: false,
                employeeId: binding.employeeId, bindingId: binding.id, reason: 'EMPLOYEE_NOT_ACTIVE',
            };
        }
        const appointment = this.latestEffectiveAppointment(binding.employeeId);
        if (!appointment) {
            return {
                agentId: id, bound: true, permitEffective: false,
                employeeId: binding.employeeId, bindingId: binding.id, reason: 'NO_EFFECTIVE_APPOINTMENT',
            };
        }
        return {
            agentId: id, bound: true, permitEffective: true,
            employeeId: binding.employeeId, bindingId: binding.id,
        };
    }
}
