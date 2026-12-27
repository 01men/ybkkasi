/**
 * 执行中枢纯决策层（domain）—— 无 IO、无时钟、无数据库。
 *
 * 移植自 Paperclip wake-queue 的核心设计：策略从 IO 中彻底剥离，
 * 因此可以表驱动穷举边界（对齐其 policy.test.ts 的测试强度思路）。
 * 这里只放决策函数与纯工具；任何「读库/读时钟」的逻辑一律留在服务层
 * （application），把事实（facts）算好再喂进来。
 * 例外：面向用户的拒绝文案经 platform-i18n t()（以请求/安装级 locale 输出，词典未命中降级中文）。
 */
import { t } from "../../platform-i18n/src/index.js";
/**
 * 唤醒准入三态裁决。决策与 CAS 是两层机制：
 * 本函数在事务外给出决策；存储层的 `executionRunId IS NULL` 守卫只是
 * 防重复取锁的兜底护栏，不作为决策信号（Paperclip 原设计）。
 */
export function decideWakeAdmission(f) {
    if (f.allowRunCoalescing !== false &&
        f.sameDurableActor !== false &&
        f.isSameExecutionAgent &&
        !f.shouldDeferFollowupWake &&
        !f.shouldQueueFollowupForRunningWake &&
        f.availableActiveExecutionRunPresent) {
        return { kind: 'coalesce' };
    }
    if (f.availableActiveExecutionRunPresent) {
        return { kind: 'defer' };
    }
    return { kind: 'proceed' };
}
export function decideReleaseRecovery(f) {
    if (f.runMissing || f.runSettled)
        return { kind: 'force-release' };
    if (f.lockTimedOut)
        return { kind: 'timeout-run' };
    return { kind: 'keep' };
}
// ---------------------------------------------------------------------------
// 名称归一化（Paperclip normalizeAgentKey 同义）
// ---------------------------------------------------------------------------
/** Agent 名称规范键：比较「是否同一 Agent 的连续唤醒」用，避免大小写/空白抖动。 */
export function normalizeAgentKey(name) {
    return String(name ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}
// ---------------------------------------------------------------------------
// 目标血缘物化
// ---------------------------------------------------------------------------
/**
 * 血缘物化：goalChain（根→父→本目标）+ projectId 拼为 issue.goalAncestry，
 * 读取血缘不需递归查库（目标树很浅，写时物化、读时直读）。
 */
export function materializeGoalAncestry(goalChain, projectId) {
    return [...goalChain, ...(projectId ? [projectId] : [])];
}
/** 血缘摘要（注入 Agent 上下文用）：[目标链…] → 「根 › 父 › 目标 › 项目」。 */
export function lineageSummary(ancestry, titles) {
    return ancestry.map((id) => titles[id] ?? id).join(' › ') || '（未挂目标/项目）';
}
/** 拼装「为什么而干」的上下文包：目标/项目/任务/前置 + 治理范围注记。 */
export function buildIssueContextPack(input) {
    const lines = ['【本任务服务于】'];
    lines.push(input.goalTitle
        ? `目标：${input.goalTitle}${input.goalMetric ? `（指标：${input.goalMetric}）` : ''}`
        : '目标：（未挂目标）');
    const projectNames = input.projectNames ?? [];
    if (projectNames.length > 0)
        lines.push(`项目：${projectNames.join('、')}`);
    lines.push(`你的任务：${input.issueTitle}`);
    const blockerTitles = input.blockerTitles ?? [];
    lines.push(blockerTitles.length > 0 ? `前置：等待「${blockerTitles.join('」「')}」完成` : '前置：无阻塞依赖');
    lines.push('', '【可用范围】');
    if (input.permissionNote)
        lines.push(input.permissionNote);
    if (input.dataClass)
        lines.push(`可访问数据密级上限：${input.dataClass}（更高密级需申请）`);
    if (input.budgetNote)
        lines.push(input.budgetNote);
    return lines.join('\n');
}
/**
 * 健康分档：offline（非运行态）→ frozen（冻结）→ healthy（心跳新鲜）
 * → stale（心跳迟滞）→ silent（长期无心跳）。新鲜窗口取心跳周期的 3 倍
 * （容忍两轮漏报），迟滞窗口 9 倍；未配置心跳的 Agent 按 24h/72h 宽松两档（提报义务口径）。
 */
export function computeAgentHealth(f) {
    if (f.agentStatus !== 'online' && f.agentStatus !== 'trial')
        return 'offline';
    if (f.frozen)
        return 'frozen';
    const configured = (f.heartbeatIntervalMinutes ?? 0) > 0;
    const baseMs = configured ? f.heartbeatIntervalMinutes * 60_000 : 24 * 3_600_000;
    const last = f.lastHeartbeatAt ?? f.lastMetricsReportAt;
    if (last === null)
        return 'silent';
    if (f.nowMs - last <= baseMs * 3)
        return 'healthy';
    if (f.nowMs - last <= baseMs * 9)
        return 'stale';
    return 'silent';
}
/** 显式流转表：done/cancelled 为终态；review 可打回 in_progress。 */
export const ISSUE_TRANSITIONS = {
    todo: ['in_progress', 'cancelled'],
    in_progress: ['review', 'cancelled'],
    review: ['done', 'in_progress', 'cancelled'],
    done: [],
    cancelled: [],
};
export function issueCanTransition(from, to) {
    return ISSUE_TRANSITIONS[from]?.includes(to) ?? false;
}
/** 前置依赖是否已解除：blocker 全部终态（done 视为解除，cancelled 也解除等待——不再无限挂起）。 */
export function blockersResolved(blockerStatuses) {
    return blockerStatuses.every((status) => status === 'done' || status === 'cancelled');
}
// ---------------------------------------------------------------------------
// 例行调度：最小 5 段 cron（分钟粒度）
// ---------------------------------------------------------------------------
/** 单字段匹配：`*`、`a`、`a-b`、`a/b`（步进）、逗号列表。 */
export function cronFieldMatches(field, value, min, max) {
    for (const part of field.split(',')) {
        const [range, stepRaw] = part.split('/');
        const step = stepRaw === undefined ? 1 : Number(stepRaw);
        if (!Number.isInteger(step) || step < 1)
            continue;
        let from = min;
        let to = max;
        if (range !== undefined && range !== '*' && range !== '') {
            const dash = range.indexOf('-');
            if (dash >= 0) {
                from = Number(range.slice(0, dash));
                to = Number(range.slice(dash + 1));
            }
            else {
                from = Number(range);
                to = stepRaw === undefined ? from : max;
            }
        }
        if (!Number.isInteger(from) || !Number.isInteger(to))
            continue;
        if (from < min || to > max || from > to)
            continue;
        if (value >= from && value <= to && (value - from) % step === 0)
            return true;
    }
    return false;
}
/** 5 段 cron（分 时 日 月 周）在给定时刻是否命中。周 0/7 均为周日。 */
export function cronMatches(expr, at) {
    const fields = expr.trim().split(/\s+/);
    if (fields.length !== 5)
        return false;
    const minute = at.getUTCMinutes();
    const hour = at.getUTCHours();
    const dom = at.getUTCDate();
    const month = at.getUTCMonth() + 1;
    const dowRaw = at.getUTCDay();
    const dow = dowRaw === 0 ? 7 : dowRaw;
    const [fMinute, fHour, fDom, fMonth, fDow] = fields;
    if (!cronFieldMatches(fMinute ?? '', minute, 0, 59))
        return false;
    if (!cronFieldMatches(fHour ?? '', hour, 0, 23))
        return false;
    if (!cronFieldMatches(fMonth ?? '', month, 1, 12))
        return false;
    // 日与周的 POSIX 语义：两者都收窄（非 *）时命中其一即可
    const domRestricted = fDom !== undefined && fDom !== '*' && fDom !== '';
    const dowRestricted = fDow !== undefined && fDow !== '*' && fDow !== '';
    const domHit = cronFieldMatches(fDom ?? '', dom, 1, 31);
    // 周日兼容 0 与 7 两种写法（value 侧已归一到 7，字段写 0 时按 0 再试一次）
    const dowHit = cronFieldMatches(fDow ?? '', dow, 0, 7) || (dowRaw === 0 && cronFieldMatches(fDow ?? '', 0, 0, 0));
    if (domRestricted && dowRestricted)
        return domHit || dowHit;
    return domHit && dowHit;
}
/** cron 合法性校验（登记时用，给用户即时反馈）。 */
export function cronIsValid(expr) {
    const fields = expr.trim().split(/\s+/);
    if (fields.length !== 5)
        return false;
    const ranges = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
    return fields.every((field, index) => {
        const [min, max] = ranges[index];
        // 逐 part 试匹配一个必然落在范围内的值不充分——校验词法结构即可
        return field.split(',').every((part) => {
            const [range, stepRaw] = part.split('/');
            if (stepRaw !== undefined && (!/^\d+$/.test(stepRaw) || Number(stepRaw) < 1))
                return false;
            if (range === '*' || range === '')
                return true;
            if (!/^\d+(-\d+)?$/.test(range))
                return false;
            const [a, b] = range.split('-');
            const from = Number(a);
            const to = b === undefined ? from : Number(b);
            return from >= min && to <= max && from <= to;
        });
    });
}
// ---------------------------------------------------------------------------
// 唤醒幂等键
// ---------------------------------------------------------------------------
export function wakeIdempotencyKey(trigger, parts) {
    return [trigger, ...parts.map((p) => String(p ?? ''))].join(':');
}
/**
 * 认领幂等裁决（D05/D06）：受管员工按 employeeId 判同（换绑 Agent 不影响幂等）；
 * legacy 机器直认领（employeeId 为空串）按 agentKey 判同。过期租约不算持有。
 */
export function decideLeaseClaim(f) {
    if (f.activeLeasePresent && !f.activeLeaseExpired) {
        const sameHolder = f.requestedEmployeeId !== ''
            ? f.existingEmployeeId === f.requestedEmployeeId
            : f.existingEmployeeId === '' && f.existingAgentKey === f.requestedAgentKey;
        if (sameHolder)
            return { kind: 'idempotent' };
        return { kind: 'held-by-other', holder: f.existingAgentKey || f.existingEmployeeId };
    }
    return { kind: 'acquire' };
}
/** 续租裁决（§11.6）：同主体 + active + 未过期才能续；旧租约/他主体/已释放一律 stale。 */
export function decideLeaseRenewal(f) {
    return f.status === 'active' && !f.expired && f.principalMatches ? { kind: 'renew' } : { kind: 'stale' };
}
/**
 * complete 主体校验（D07/§6.5/V06）：run 有租约记录时必须主体一致；
 * 旧租约（released/superseded/过期）先判 LEASE_STALE，再判主体 RUN_NOT_OWNED；
 * 无租约记录的 run 走旧路径兼容放行（校验在调用侧按需收紧）。
 */
export function decideCompleteOwnership(f) {
    if (!f.hasLeaseRecord)
        return { kind: 'allow' };
    if (f.status !== 'active' || f.expired) {
        return { kind: 'deny', code: 'LEASE_STALE', reason: t('执行租约已过期或被更高版本取代（旧租约），请先重新认领') };
    }
    if (!f.callerPrincipalId || f.callerPrincipalId !== f.leasePrincipalId) {
        return { kind: 'deny', code: 'RUN_NOT_OWNED', reason: t('该 run 不归属当前调用主体，禁止代他人交回执行回执') };
    }
    return { kind: 'allow' };
}
/**
 * get-or-create 裁决（V05）：调度预取锁留下的 run 直接被运行时认领采用（不再另造 run），
 * 只有投影缺席或脏投影（run 终态/消失）才新建——「认领已分配租约」的 run 侧语义。
 */
export function decideRunAdoption(f) {
    return f.projectedRunIdPresent && f.projectedRunRunning ? { kind: 'adopt' } : { kind: 'create' };
}
