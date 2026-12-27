/**
 * OcClient —— open-connector v1.4.0 薄适配客户端（契约锁定隔离层）。
 *
 * 全仓唯一感知上游 HTTP 契约的位置；升级 sidecar 版本前先跑 selftest 契约锁定测试组（T-01）。
 * 契约面（计划书 §2.3 表逐条对应）：
 *   GET  /v1/health                        探活 {success,data:{ok,runtime}}
 *   GET  /v1/providers                     provider 目录
 *   GET  /v1/actions[?service=]            action 目录（含 requiredScopes/providerPermissions/inputSchema）
 *   GET  /v1/actions/:actionId             action 详情
 *   GET  /api/actions/:actionId/agent.md   连接向导指南（admin 接口，文本）
 *   PUT/DELETE /api/connections/:service    连接管理（GET /api/connections 列表）
 *   POST /api/oauth/authorizations         OAuth 发起 → {authorizationUrl, state}
 *   POST/GET/PUT/DELETE /api/runtime-tokens oct_ 运行时令牌（值仅创建时返回一次）
 *   POST /v1/actions/:actionId             数据面执行（Bearer oct_ + x-oo-connector-alias + Idempotency-Key）
 *   GET  /api/runs                         run 日志（cursor 分页 + runtimeTokenId 过滤）
 *
 * 统一信封：成功 { success:true, data, meta }；失败 { success:false, errorCode }。
 * 上游文档未载项（如实声明）：PUT connections 与 POST authorizations 的成功状态码未载——
 * 按默认 200 处理并断言信封 success:true。
 */
import { OcError, OcUnavailableError } from "./errors.js";
import { t } from "../../platform-i18n/src/index.js";
export const OC_VERSION_PIN = 'v1.4.0';
const DEFAULT_TIMEOUT_MS = 15_000;
export class OcClient {
    baseUrl;
    /** 管理面 Bearer（/api/*）；数据面 oct_ 由 executeAction 显式传入。 */
    adminToken;
    timeoutMs;
    constructor(baseUrl, adminToken, timeoutMs = DEFAULT_TIMEOUT_MS) {
        this.baseUrl = baseUrl;
        this.adminToken = adminToken;
        this.timeoutMs = timeoutMs;
    }
    // -- 公共请求基座 ---------------------------------------------------------
    async request(path, init = {}) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), init.timeoutMs ?? this.timeoutMs);
        let response;
        try {
            response = await fetch(`${this.baseUrl.replace(/\/$/, '')}${path}`, {
                method: init.method ?? 'GET',
                headers: {
                    ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
                    ...((init.bearer ?? this.adminToken) ? { authorization: `Bearer ${init.bearer ?? this.adminToken}` } : {}),
                    ...(init.acceptText ? { accept: 'text/plain' } : {}),
                },
                ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
                signal: controller.signal,
            });
        }
        catch (error) {
            const message = error instanceof Error ? (error.name === 'AbortError' ? t('open-connector 响应超时（{timeout}ms）', { timeout: init.timeoutMs ?? this.timeoutMs }) : error.message) : String(error);
            throw new OcUnavailableError(t('连接器网关不可达：{reason}', { reason: message }));
        }
        finally {
            clearTimeout(timer);
        }
        const text = await response.text().catch(() => '');
        if (init.acceptText && !text.startsWith('{')) {
            return { status: response.status, json: null, text };
        }
        let json = null;
        if (text.trim().length > 0) {
            try {
                json = JSON.parse(text);
            }
            catch {
                throw new OcUnavailableError(t('open-connector 响应不是合法 JSON（HTTP {status}）：{body}', { status: response.status, body: text.slice(0, 120) }));
            }
        }
        return { status: response.status, json, text };
    }
    /** 信封解包：非 2xx 或 success:false 统一抛 OcError（错误码保留透传）。 */
    async envelope(path, init = {}) {
        const { status, json, text } = await this.request(path, init);
        if (json === null) {
            throw new OcUnavailableError(t('open-connector 响应缺少 JSON 信封（HTTP {status}）：{path}', { status, path }));
        }
        if (json.success === false || status >= 400) {
            const code = String(json.errorCode ?? json.error?.code ?? `http_${status}`);
            throw new OcError(code, typeof json.message === 'string' ? json.message : t('{path} 失败：HTTP {status} {body}', { path, status, body: text.slice(0, 160) }), undefined, undefined);
        }
        return { data: json.data ?? null, meta: (json.meta && typeof json.meta === 'object' ? json.meta : {}) };
    }
    // -- 健康与目录 -----------------------------------------------------------
    async health() {
        const { json, status } = await this.request('/v1/health');
        if (status >= 400 || !json || json.success === false) {
            throw new OcUnavailableError(t('健康检查失败：HTTP {status}', { status }));
        }
        const data = (json.data && typeof json.data === 'object' ? json.data : {});
        return { ok: data.ok === true, runtime: typeof data.runtime === 'string' ? data.runtime : undefined };
    }
    async listProviders() {
        const { data } = await this.envelope('/v1/providers');
        return Array.isArray(data) ? data : [];
    }
    async listActions(service) {
        const path = service ? `/v1/actions?service=${encodeURIComponent(service)}` : '/v1/actions';
        const { data } = await this.envelope(path);
        return Array.isArray(data) ? data : [];
    }
    async getAction(actionId) {
        const { data } = await this.envelope(`/v1/actions/${encodeURIComponent(actionId)}`);
        return (data ?? {});
    }
    /** 连接向导指南代理展示（admin 接口返回 markdown 文本）。 */
    async getActionGuide(actionId) {
        const { text, status } = await this.request(`/api/actions/${encodeURIComponent(actionId)}/agent.md`, { acceptText: true });
        if (status >= 400)
            throw new OcError(`http_${status}`, t('agent.md 获取失败（HTTP {status}）', { status }));
        return text;
    }
    // -- 连接管理 -------------------------------------------------------------
    async listConnections() {
        const { data } = await this.envelope('/api/connections');
        return Array.isArray(data) ? data : [];
    }
    /** 成功状态码上游未载——按默认 200 处理并断言信封 success:true（envelope 已断言）。 */
    async upsertConnection(service, body) {
        const { data } = await this.envelope(`/api/connections/${encodeURIComponent(service)}`, { method: 'PUT', body });
        return (data ?? {});
    }
    async deleteConnection(service, connectionName) {
        await this.envelope(`/api/connections/${encodeURIComponent(service)}`, { method: 'DELETE', body: { ...(connectionName ? { connectionName } : {}) } });
    }
    // -- OAuth -----------------------------------------------------------------
    async createOAuthAuthorization(payload) {
        const { data } = await this.envelope('/api/oauth/authorizations', { method: 'POST', body: payload });
        return (data ?? {});
    }
    // -- oct_ 运行时令牌 -------------------------------------------------------
    /** token 值仅在本响应出现一次，调用方必须立刻接管（本平台选择内存缓存，不落盘）。 */
    async createRuntimeToken(policy) {
        const { data } = await this.envelope('/api/runtime-tokens', { method: 'POST', body: policy });
        return (data ?? {});
    }
    async listRuntimeTokens() {
        const { data } = await this.envelope('/api/runtime-tokens');
        return Array.isArray(data) ? data : [];
    }
    /** 策略更新：policy 必须四数组全发（调用方责任，见 mirrorTokenPolicy）。 */
    async updateRuntimeToken(id, policy) {
        const { data } = await this.envelope(`/api/runtime-tokens/${encodeURIComponent(id)}`, { method: 'PUT', body: policy });
        return (data ?? {});
    }
    async deleteRuntimeToken(id) {
        await this.envelope(`/api/runtime-tokens/${encodeURIComponent(id)}`, { method: 'DELETE' });
    }
    // -- 数据面执行与运行日志 ---------------------------------------------------
    /** 执行 action：oct_ 令牌 + x-oo-connector-alias 选命名连接；写类建议携带 Idempotency-Key。 */
    async executeAction(actionId, options, octToken) {
        const { status, json } = await this.requestRawWithHeaders(`/v1/actions/${encodeURIComponent(actionId)}`, 'POST', { input: options.input ?? {} }, octToken, {
            ...(options.alias ? { 'x-oo-connector-alias': options.alias } : {}),
            ...(options.idempotencyKey ? { 'idempotency-key': options.idempotencyKey } : {}),
        });
        if (json && (json.success === false || status >= 400)) {
            const code = String(json.errorCode ?? `http_${status}`);
            throw new OcError(code, typeof json.message === 'string' ? json.message : t('action {action} 执行失败（HTTP {status}）', { action: actionId, status }));
        }
        return {
            data: json?.data ?? null,
            meta: (json?.meta && typeof json.meta === 'object' ? json.meta : {}),
            raw: (json ?? {}),
        };
    }
    async requestRawWithHeaders(path, method, body, bearer, extraHeaders) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        try {
            const response = await fetch(`${this.baseUrl.replace(/\/$/, '')}${path}`, {
                method,
                headers: {
                    'content-type': 'application/json',
                    authorization: `Bearer ${bearer}`,
                    ...extraHeaders,
                },
                body: JSON.stringify(body),
                signal: controller.signal,
            });
            const text = await response.text().catch(() => '');
            let json = null;
            try {
                json = text.trim() ? JSON.parse(text) : null;
            }
            catch {
                throw new OcUnavailableError(t('执行响应不是合法 JSON（HTTP {status}）：{body}', { status: response.status, body: text.slice(0, 120) }));
            }
            return { status: response.status, json, text };
        }
        catch (error) {
            if (error instanceof OcError || error instanceof OcUnavailableError)
                throw error;
            const message = error instanceof Error ? (error.name === 'AbortError' ? t('执行超时（{timeout}ms）', { timeout: this.timeoutMs }) : error.message) : String(error);
            throw new OcUnavailableError(t('连接器网关不可达：{reason}', { reason: message }));
        }
        finally {
            clearTimeout(timer);
        }
    }
    // -- runs 对账 --------------------------------------------------------------
    /** cursor 分页：cursor 为 encodeURIComponent(JSON.stringify({startedAt,id}))。 */
    async listRuns(params = {}) {
        const search = new URLSearchParams();
        if (params.limit !== undefined)
            search.set('limit', String(params.limit));
        if (params.cursor)
            search.set('cursor', params.cursor);
        if (params.service)
            search.set('service', params.service);
        if (params.actionId)
            search.set('actionId', params.actionId);
        if (params.ok !== undefined)
            search.set('ok', String(params.ok));
        const suffix = search.size > 0 ? `?${search.toString()}` : '';
        const { data } = await this.envelope(`/api/runs${suffix}`);
        const record = (data && typeof data === 'object' ? data : {});
        return {
            items: Array.isArray(record.items) ? record.items : [],
            ...(typeof record.nextCursor === 'string' && record.nextCursor ? { nextCursor: record.nextCursor } : {}),
        };
    }
}
