import { Service } from '@deepseek-ai/cordis';
import { t } from "../../platform-i18n/src/index.js";
import { WORKFORCE_TABLES } from "./contract.js";
/** 契约接口键 → 表名（WORKFORCE_TABLES 的权威键）。 */
const TABLE_NAMES = {
    employees: 'workforce_employees',
    bindings: 'workforce_bindings',
    appointments: 'workforce_appointments',
    grants: 'workforce_resource_grants',
    manifests: 'workforce_manifests',
    permits: 'workforce_permits',
    invocations: 'workforce_invocations',
    usageLinks: 'workforce_usage_links',
    artifacts: 'workforce_artifacts',
    deliverables: 'workforce_deliverables',
    outbox: 'workforce_outbox',
};
/**
 * 基于 txnStore 的通用 TableStore 实现。
 *
 * jsonFields 口径（契约 WorkforceTableSpec.jsonFields）：
 *   - 标注字段写入时 JSON 序列化、读出时反序列化；值本身已是字符串则按「已序列化文本」原样落库；
 *   - 当前 WORKFORCE_TABLES 各表的 JSON 载荷（grantsJson/actionsJson/toolsJson/argsSummaryJson 等）
 *     均以 *Json TEXT 列承载、记录类型即声明为 string，故各表 jsonFields 现为空——
 *     机制保留给后续 additive 扩展字段，不改动既有列语义（§11.3 additive-only）；
 *   - findWhere 对 jsonFields 按存储文本等值匹配（不做结构化匹配）：查询方须传入与落库一致的
 *     序列化文本；未标注字段按原值等值匹配。
 */
class TxnTableStore {
    svc;
    spec;
    constructor(svc, spec) {
        this.svc = svc;
        this.spec = spec;
    }
    /** 写入编码：jsonFields 序列化，其余原值（undefined 归 null）。 */
    encodeField(field, value) {
        if ((this.spec.jsonFields ?? []).includes(field)) {
            if (typeof value === 'string')
                return value;
            return JSON.stringify(value ?? null);
        }
        return (value === undefined ? null : value);
    }
    encodeRow(record) {
        const row = {};
        for (const [key, value] of Object.entries(record))
            row[key] = this.encodeField(key, value);
        return row;
    }
    /** 读出解码：jsonFields 反序列化；坏 JSON 按原始文本保留（诚实呈现，不静默修复）。 */
    decodeRow(row) {
        const jsonFields = this.spec.jsonFields ?? [];
        if (jsonFields.length === 0)
            return row;
        const out = { ...row };
        for (const field of jsonFields) {
            const raw = out[field];
            if (typeof raw !== 'string')
                continue;
            try {
                out[field] = JSON.parse(raw);
            }
            catch {
                /* 存量文本非合法 JSON：保留原文，由上层显式报错 */
            }
        }
        return out;
    }
    insert(row) {
        // 唯一索引/主键冲突在此直接抛出；服务层应在 txn 内预检并翻译为中文领域错误
        this.svc.insert(this.spec.name, this.encodeRow(row));
    }
    get(id) {
        const row = this.svc.one(this.spec.name, { id });
        return row ? this.decodeRow(row) : undefined;
    }
    all() {
        return this.svc.all(this.spec.name).map((row) => this.decodeRow(row));
    }
    findWhere(where) {
        const encoded = {};
        for (const [key, value] of Object.entries(where))
            encoded[key] = this.encodeField(key, value);
        return this.svc.all(this.spec.name, encoded).map((row) => this.decodeRow(row));
    }
    update(id, patch) {
        const encoded = this.encodeRow(patch);
        if (Object.keys(encoded).length === 0)
            return;
        this.svc.updateByKey(this.spec.name, ['id'], [id], encoded);
    }
    delete(id) {
        // 表名来自冻结契约（ensureTable 已按标识符白名单校验），此处仅拼接常量
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(this.spec.name))
            throw new Error(t('非法表名：{name}', { name: this.spec.name }));
        this.svc.run(`DELETE FROM ${this.spec.name} WHERE id = ?`, [id]);
    }
    count() {
        return this.svc.count(this.spec.name);
    }
}
/**
 * WorkforceStoreService（provide 'workforceStore'）。
 *
 * 唯一性域校验约定（写路径纪律）：本服务不内置业务规则；服务层必须在 store.txn 内
 * 先查后写完成唯一性域校验并抛中文错误，例如：
 *   - employee+version 冲突 → `throw new Error('该员工已存在同名任用版本…')`（路由层 400）；
 *   - run+stepKey 不同参数命中唯一约束 → WorkforceError('STEP_ARGUMENT_CONFLICT')（仅限调用步骤）；
 *   - 同 Agent 二次 active 绑定 → WorkforceError('PRINCIPAL_BINDING_MISMATCH')。
 */
export class WorkforceStoreService extends Service {
    static provide = 'workforceStore';
    svc;
    employees;
    bindings;
    appointments;
    grants;
    manifests;
    permits;
    invocations;
    usageLinks;
    artifacts;
    deliverables;
    outbox;
    constructor(ctx, config = {}) {
        super(ctx, 'workforceStore');
        void config; // txnStore 底座由 platform-core 以同一 dataDir 建库；此处仅对齐配置形状
        // txnStore 属基础层（platform-core），本插件依赖清单已声明；经结构化读取避免装配顺序耦合
        this.svc = ctx.txnStore;
        this.employees = new TxnTableStore(this.svc, WORKFORCE_TABLES[TABLE_NAMES.employees]);
        this.bindings = new TxnTableStore(this.svc, WORKFORCE_TABLES[TABLE_NAMES.bindings]);
        this.appointments = new TxnTableStore(this.svc, WORKFORCE_TABLES[TABLE_NAMES.appointments]);
        this.grants = new TxnTableStore(this.svc, WORKFORCE_TABLES[TABLE_NAMES.grants]);
        this.manifests = new TxnTableStore(this.svc, WORKFORCE_TABLES[TABLE_NAMES.manifests]);
        this.permits = new TxnTableStore(this.svc, WORKFORCE_TABLES[TABLE_NAMES.permits]);
        this.invocations = new TxnTableStore(this.svc, WORKFORCE_TABLES[TABLE_NAMES.invocations]);
        this.usageLinks = new TxnTableStore(this.svc, WORKFORCE_TABLES[TABLE_NAMES.usageLinks]);
        this.artifacts = new TxnTableStore(this.svc, WORKFORCE_TABLES[TABLE_NAMES.artifacts]);
        this.deliverables = new TxnTableStore(this.svc, WORKFORCE_TABLES[TABLE_NAMES.deliverables]);
        this.outbox = new TxnTableStore(this.svc, WORKFORCE_TABLES[TABLE_NAMES.outbox]);
        // 装配即迁移（幂等建表）：后续服务可直接读写，不必显式调用 migrate
        this.migrate();
    }
    /** 迁移：遍历 WORKFORCE_TABLES 建齐表/唯一索引/普通索引（幂等；DDL 纳入同事务）。 */
    migrate() {
        this.txn(() => {
            for (const spec of Object.values(WORKFORCE_TABLES)) {
                this.svc.ensureTable(spec.name, spec.columns, { uniques: spec.uniques, indexes: spec.indexes });
            }
        });
    }
    /** BEGIN IMMEDIATE 同步事务（txnStore 包装）：短检查/预留/提交用；网络调用严禁入内。 */
    txn(fn) {
        return this.svc.txn(fn);
    }
}
