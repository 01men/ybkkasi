import { Service } from '@deepseek-ai/cordis';
import { t } from "../../platform-i18n/src/index.js";
/** 默认巡检间隔：6 小时（与 usage 保留巡检同节奏）。 */
const DEFAULT_INTERVAL_MS = 6 * 3_600_000;
/** 构造期首跑延迟（毫秒）：照 plugin-usage retention 的 20s。 */
const FIRST_SWEEP_DELAY_MS = 20_000;
/** run 终态全集（exec-hub RunStatus 除 running 外三态）；字面同步，结构化探测不产生依赖。 */
const TERMINAL_RUN_STATUSES = new Set(['completed', 'failed', 'timeout']);
export class MaintenanceService extends Service {
    static provide = 'workforceMaintenance';
    /** 巡检间隔（毫秒）；0=定时停用，仅 admin 手动触发。 */
    intervalMs;
    timer;
    constructor(ctx) {
        super(ctx, 'workforceMaintenance');
        const parsed = Number(process.env.WORKFORCE_MAINTENANCE_INTERVAL_MS ?? DEFAULT_INTERVAL_MS);
        this.intervalMs = Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_INTERVAL_MS;
        const logger = ctx.logger('workforce');
        if (this.intervalMs > 0) {
            logger.info(`workforce 台账巡检：每 ${this.intervalMs}ms（WORKFORCE_MAINTENANCE_INTERVAL_MS，0=停用定时仅手动）`);
            const first = setTimeout(() => void this.sweep(), FIRST_SWEEP_DELAY_MS);
            ctx.effect(() => () => clearTimeout(first));
            this.timer = setInterval(() => void this.sweep(), this.intervalMs);
            this.timer.unref?.(); // OPT-P3-02：嵌入形态不挂起事件循环（lint-timers 硬门禁）
            ctx.effect(() => () => {
                if (this.timer)
                    clearInterval(this.timer);
            });
        }
        else {
            logger.info('workforce 台账巡检定时器停用（WORKFORCE_MAINTENANCE_INTERVAL_MS=0），仅 admin 手动触发');
        }
    }
    // -- 依赖（结构化探测，不反向依赖 exec-hub；store 缺席按可观测错误处理） ------------------
    get store() {
        const store = this.ctx.workforceStore;
        if (!store || typeof store.txn !== 'function') {
            throw new Error(t('workforceStore 未就绪（迁移未完成），台账巡检无法执行'));
        }
        return store;
    }
    execHub() {
        return this.ctx.execHub;
    }
    // -- 巡检主体（定时器与 admin 手动口共用同一函数） -----------------------------------------
    run() {
        const now = new Date().toISOString();
        // 1. 过期 permit 落账：仓库内唯一写 'expired' 处（逐行短事务；不发事件、不动 exec-hub）
        const expiredPermits = [];
        for (const permit of this.store.permits.findWhere({ status: 'active' })) {
            if (!permit.expiresAt || permit.expiresAt > now)
                continue;
            this.store.txn(() => {
                this.store.permits.update(permit.id, { status: 'expired' });
            });
            expiredPermits.push(permit.id);
        }
        // 2. 终态 run 台账盘点（只计数不删行——审计账本「终态封存」，与租约同口径）
        const hub = this.execHub();
        const terminalRunIds = new Set((hub && typeof hub.runs === 'function' ? hub.runs().all() : [])
            .filter((run) => TERMINAL_RUN_STATUSES.has(run.status))
            .map((run) => run.id));
        const onTerminal = (rows) => rows.filter((row) => row.runId !== '' && terminalRunIds.has(row.runId)).length;
        return {
            ranAt: now,
            expiredPermits,
            terminalRunCount: terminalRunIds.size,
            permitsOnTerminalRuns: onTerminal(this.store.permits.all()),
            invocationsOnTerminalRuns: onTerminal(this.store.invocations.all()),
            deliverablesOnTerminalRuns: onTerminal(this.store.deliverables.all()),
        };
    }
    async sweep() {
        try {
            const result = this.run();
            this.ctx.logger('workforce').info(`workforce 台账巡检：过期 permit 落账 ${result.expiredPermits.length} 条；` +
                `终态 run ${result.terminalRunCount} 个（挂 permit ${result.permitsOnTerminalRuns}/` +
                `invocation ${result.invocationsOnTerminalRuns}/deliverable ${result.deliverablesOnTerminalRuns} 行，封存不删行）`);
        }
        catch (error) {
            this.ctx.logger('workforce').warn('workforce 台账巡检失败', error);
        }
    }
}
