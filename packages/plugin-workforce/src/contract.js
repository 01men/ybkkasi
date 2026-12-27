/** 领域错误：code 为统一拒绝码（中文映射见 platform-core WORK_DENY_CODE_LABELS）。 */
export class WorkforceError extends Error {
    code;
    httpStatus;
    constructor(code, message, httpStatus = 403) {
        super(message);
        this.name = 'WorkforceError';
        this.code = code;
        this.httpStatus = httpStatus;
    }
}
export const WORKFORCE_TABLES = {
    workforce_employees: {
        name: 'workforce_employees',
        columns: {
            id: 'TEXT NOT NULL', name: 'TEXT NOT NULL', displayName: "TEXT NOT NULL DEFAULT ''",
            orgId: 'TEXT NOT NULL', supervisorUserId: "TEXT NOT NULL DEFAULT ''",
            status: 'TEXT NOT NULL', primaryAgentId: "TEXT NOT NULL DEFAULT ''",
            createdAt: 'TEXT NOT NULL', updatedAt: 'TEXT NOT NULL',
        },
        indexes: [['orgId'], ['status']],
    },
    workforce_bindings: {
        name: 'workforce_bindings',
        columns: {
            id: 'TEXT NOT NULL', employeeId: 'TEXT NOT NULL', agentId: 'TEXT NOT NULL',
            principalId: "TEXT NOT NULL DEFAULT ''", runtime: "TEXT NOT NULL DEFAULT 'dsh'",
            capabilityVersion: 'INTEGER NOT NULL DEFAULT 1', status: 'TEXT NOT NULL',
            createdAt: 'TEXT NOT NULL', updatedAt: 'TEXT NOT NULL',
        },
        indexes: [['employeeId'], ['agentId'], ['status']],
    },
    workforce_appointments: {
        name: 'workforce_appointments',
        columns: {
            id: 'TEXT NOT NULL', employeeId: 'TEXT NOT NULL', version: 'INTEGER NOT NULL',
            position: "TEXT NOT NULL DEFAULT ''", orgId: 'TEXT NOT NULL', dataClass: "TEXT NOT NULL DEFAULT 'internal'",
            effectiveFrom: 'TEXT NOT NULL', effectiveUntil: "TEXT NOT NULL DEFAULT ''",
            grantsJson: "TEXT NOT NULL DEFAULT '[]'", approvedBy: "TEXT NOT NULL DEFAULT ''",
            approvalRef: "TEXT NOT NULL DEFAULT ''", status: 'TEXT NOT NULL', statusReason: "TEXT NOT NULL DEFAULT ''",
            createdAt: 'TEXT NOT NULL', updatedAt: 'TEXT NOT NULL',
        },
        uniques: [['employeeId', 'version']],
        indexes: [['employeeId'], ['status']],
    },
    workforce_resource_grants: {
        name: 'workforce_resource_grants',
        columns: {
            id: 'TEXT NOT NULL', appointmentId: 'TEXT NOT NULL',
            kind: 'TEXT NOT NULL', registryId: 'TEXT NOT NULL',
            actionsJson: "TEXT NOT NULL DEFAULT '[]'", risk: "TEXT NOT NULL DEFAULT 'read'",
            constraintsJson: "TEXT NOT NULL DEFAULT '{}'", ref: "TEXT NOT NULL DEFAULT ''",
            status: 'TEXT NOT NULL', lastError: "TEXT NOT NULL DEFAULT ''", checkedAt: "TEXT NOT NULL DEFAULT ''",
            createdAt: 'TEXT NOT NULL', updatedAt: 'TEXT NOT NULL',
        },
        indexes: [['appointmentId'], ['status']],
    },
    workforce_manifests: {
        name: 'workforce_manifests',
        columns: {
            id: 'TEXT NOT NULL', appointmentId: 'TEXT NOT NULL', version: 'INTEGER NOT NULL',
            toolsJson: "TEXT NOT NULL DEFAULT '[]'", skillPinsJson: "TEXT NOT NULL DEFAULT '[]'",
            status: "TEXT NOT NULL DEFAULT 'draft'", createdAt: 'TEXT NOT NULL',
        },
        uniques: [['appointmentId', 'version']],
        indexes: [['appointmentId']],
    },
    workforce_permits: {
        name: 'workforce_permits',
        columns: {
            id: 'TEXT NOT NULL', employeeId: 'TEXT NOT NULL', agentId: 'TEXT NOT NULL', principalId: 'TEXT NOT NULL',
            appointmentId: 'TEXT NOT NULL', appointmentVersion: 'INTEGER NOT NULL',
            manifestId: 'TEXT NOT NULL', issueId: "TEXT NOT NULL DEFAULT ''", runId: "TEXT NOT NULL DEFAULT ''",
            leaseId: "TEXT NOT NULL DEFAULT ''", leaseVersion: 'INTEGER NOT NULL DEFAULT 0',
            status: 'TEXT NOT NULL', expiresAt: 'TEXT NOT NULL', createdAt: 'TEXT NOT NULL',
            revokedAt: "TEXT NOT NULL DEFAULT ''", revokedReason: "TEXT NOT NULL DEFAULT ''",
        },
        indexes: [['employeeId', 'status'], ['principalId'], ['runId']],
    },
    workforce_invocations: {
        name: 'workforce_invocations',
        columns: {
            id: 'TEXT NOT NULL', employeeId: 'TEXT NOT NULL', appointmentId: 'TEXT NOT NULL',
            appointmentVersion: 'INTEGER NOT NULL', runId: 'TEXT NOT NULL', permitId: 'TEXT NOT NULL',
            stepKey: 'TEXT NOT NULL', kind: 'TEXT NOT NULL', registryId: 'TEXT NOT NULL',
            action: 'TEXT NOT NULL', risk: "TEXT NOT NULL DEFAULT 'read'",
            argsHash: 'TEXT NOT NULL', argsSummaryJson: "TEXT NOT NULL DEFAULT '{}'",
            status: 'TEXT NOT NULL', errorCode: "TEXT NOT NULL DEFAULT ''", message: "TEXT NOT NULL DEFAULT ''",
            gatewayRefJson: "TEXT NOT NULL DEFAULT '{}'", usageEventIdsJson: "TEXT NOT NULL DEFAULT '[]'",
            approvalRef: "TEXT NOT NULL DEFAULT ''", latencyMs: 'INTEGER NOT NULL DEFAULT 0',
            createdAt: 'TEXT NOT NULL', settledAt: "TEXT NOT NULL DEFAULT ''",
        },
        // 同一 run 内步骤键唯一（§11.5）；参数摘要不可变——不同参数命中唯一约束＝STEP_ARGUMENT_CONFLICT
        uniques: [['runId', 'stepKey']],
        indexes: [['employeeId'], ['permitId'], ['status']],
    },
    workforce_usage_links: {
        name: 'workforce_usage_links',
        columns: {
            id: 'TEXT NOT NULL', invocationId: 'TEXT NOT NULL', usageEventId: 'TEXT NOT NULL',
            resource: "TEXT NOT NULL DEFAULT ''", createdAt: 'TEXT NOT NULL',
        },
        uniques: [['invocationId', 'usageEventId']],
        indexes: [['invocationId']],
    },
    workforce_artifacts: {
        name: 'workforce_artifacts',
        columns: {
            id: 'TEXT NOT NULL', employeeId: 'TEXT NOT NULL', runId: "TEXT NOT NULL DEFAULT ''",
            orgId: 'TEXT NOT NULL', name: 'TEXT NOT NULL', contentType: "TEXT NOT NULL DEFAULT 'application/octet-stream'",
            sizeBytes: 'INTEGER NOT NULL DEFAULT 0', sha256: 'TEXT NOT NULL', storagePath: 'TEXT NOT NULL',
            source: "TEXT NOT NULL DEFAULT 'upload'", createdAt: 'TEXT NOT NULL',
        },
        indexes: [['employeeId'], ['runId']],
    },
    workforce_deliverables: {
        name: 'workforce_deliverables',
        columns: {
            id: 'TEXT NOT NULL', runId: 'TEXT NOT NULL', issueId: "TEXT NOT NULL DEFAULT ''",
            employeeId: 'TEXT NOT NULL', summary: "TEXT NOT NULL DEFAULT ''",
            artifactIdsJson: "TEXT NOT NULL DEFAULT '[]'", version: 'INTEGER NOT NULL',
            status: "TEXT NOT NULL DEFAULT 'submitted'", submittedAt: 'TEXT NOT NULL',
            decidedAt: "TEXT NOT NULL DEFAULT ''", decidedBy: "TEXT NOT NULL DEFAULT ''", decisionReason: "TEXT NOT NULL DEFAULT ''",
        },
        uniques: [['runId', 'version']],
        indexes: [['employeeId'], ['issueId']],
    },
    workforce_outbox: {
        name: 'workforce_outbox',
        columns: {
            id: 'TEXT NOT NULL', eventKey: 'TEXT NOT NULL', type: 'TEXT NOT NULL',
            payloadJson: "TEXT NOT NULL DEFAULT '{}'", status: "TEXT NOT NULL DEFAULT 'pending'",
            attempts: 'INTEGER NOT NULL DEFAULT 0', lastError: "TEXT NOT NULL DEFAULT ''",
            createdAt: 'TEXT NOT NULL', sentAt: "TEXT NOT NULL DEFAULT ''", consumedAt: "TEXT NOT NULL DEFAULT ''",
        },
        uniques: [['eventKey']],
        indexes: [['status']],
    },
};
// ---------------------------------------------------------------------------
// 运行时薄工具与 REST 权限点（工具在 tools.ts，路由在 routes.ts）
// ---------------------------------------------------------------------------
export const WORKFORCE_TOOLS = ['workforce_claim', 'workforce_invoke', 'workforce_renew', 'workforce_submit'];
export const WORKFORCE_PERMISSIONS = {
    read: 'workforce.read',
    write: 'workforce.write',
    admin: 'workforce.admin',
    invoke: 'workforce.invoke',
    accept: 'workforce.accept',
};
/** stepKey 合法性（§9.3）：1-96 位，字母/数字/点/下划线/连字符。 */
export const STEP_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
/** artifact 上传上限（默认 8MB；staging 受控目录，防任意路径）。 */
export const ARTIFACT_MAX_BYTES = 8 * 1024 * 1024;
