import { t } from "../../platform-i18n/src/index.js";
/** `/api/iam/users/:id` → `/api/iam/users/{id}`，并返回路径参数名列表。 */
export function toOpenApiPath(pattern) {
    const params = [];
    const path = pattern.split('/').map((segment) => {
        if (!segment.startsWith(':'))
            return segment;
        const name = segment.slice(1);
        params.push(name);
        return `{${name}}`;
    }).join('/');
    return { path: path || '/', params };
}
/** 分组标签：/api/<域>/… 取域名；/api 之外的协议面（/mcp、/oauth、/docs…）取首段。 */
function tagOf(pattern) {
    const segments = pattern.split('/').filter(Boolean);
    if (segments[0] === 'api')
        return segments[1] ?? 'api';
    return segments[0] ?? 'root';
}
/** operationId：method + 路径的标识符化（`{id}` 等参数段保留参数名）。 */
function operationIdOf(method, openApiPath) {
    const slug = openApiPath.replace(/[{}]/g, '').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    return `${method.toLowerCase()}_${slug || 'root'}`;
}
export function buildOpenApiDocument(routes, options) {
    const paths = {};
    const tags = new Set();
    // 稳定输出：按路径、方法排序；同 method+path 多次登记（幂等重复注册）只保留首条
    const sorted = [...routes].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
    for (const route of sorted) {
        const { path, params } = toOpenApiPath(route.path);
        const method = route.method.toLowerCase();
        const item = (paths[path] ??= {});
        if (item[method] !== undefined)
            continue;
        const tag = tagOf(route.path);
        tags.add(tag);
        const auth = route.auth;
        const envelope = auth.access !== 'outside-api';
        const operation = {
            operationId: operationIdOf(method, path),
            tags: [tag],
            ...(params.length > 0
                ? { parameters: params.map((name) => ({ name, in: 'path', required: true, schema: { type: 'string' } })) }
                : {}),
            responses: envelope
                ? {
                    '200': {
                        description: t('成功：统一信封 { ok: true, data }'),
                        content: { 'application/json': { schema: { $ref: '#/components/schemas/OkEnvelope' } } },
                    },
                    default: {
                        description: t('失败：统一信封 { ok: false, error: { code, message } }（401 未认证 / 403 缺权限点 / 404 不存在 / 422 校验失败）'),
                        content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } },
                    },
                }
                : { default: { description: t('协议面响应（OAuth / MCP JSON-RPC / 文档页等，不走统一信封）') } },
            // 精确鉴权声明（与 route-matrix 同口径）：guarded=权限点保护；authenticated=仅 Bearer；
            // public=免鉴权（selfValidated=处理器自带凭证校验）；outside-api=协议面自管鉴权
            'x-auth': { ...auth },
        };
        if (auth.access === 'guarded') {
            operation.security = [{ bearerAuth: [] }];
            operation['x-permission'] = auth.permission;
        }
        else if (auth.access === 'authenticated') {
            operation.security = [{ bearerAuth: [] }];
        }
        else if (auth.access === 'public') {
            operation.security = [];
        }
        item[method] = operation;
    }
    const externalBase = (options.externalBase ?? '').replace(/\/+$/, '');
    return {
        openapi: '3.0.3',
        info: {
            title: t('元冰可 · 企业 AI 资源统一管理平台 API'),
            version: options.version,
            description: t('由运行时路由台账自动生成：覆盖全部已注册端点及其鉴权要求（x-auth / x-permission）。/api/* 响应为统一 JSON 信封；逐字段契约见各插件 manifest（api.yaml）。'),
        },
        servers: [{ url: externalBase || '/' }],
        tags: [...tags].sort().map((name) => ({ name })),
        paths,
        components: {
            securitySchemes: {
                bearerAuth: {
                    type: 'http',
                    scheme: 'bearer',
                    description: t('平台令牌（人类账号 POST /api/auth/login 换取，或机器凭证签发）；/mcp 与 REST 共用同一套令牌'),
                },
            },
            schemas: {
                OkEnvelope: {
                    type: 'object',
                    required: ['ok'],
                    properties: { ok: { type: 'boolean', enum: [true] }, data: {} },
                },
                ErrorEnvelope: {
                    type: 'object',
                    required: ['ok', 'error'],
                    properties: {
                        ok: { type: 'boolean', enum: [false] },
                        error: {
                            type: 'object',
                            required: ['code', 'message'],
                            properties: { code: { type: 'string' }, message: { type: 'string' } },
                            additionalProperties: true,
                        },
                    },
                },
            },
        },
    };
}
