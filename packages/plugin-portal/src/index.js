import { Service } from '@deepseek-ai/cordis';
import { PlatformEvents } from "../../platform-core/src/index.js";
import { t } from "../../platform-i18n/src/index.js";
import { emptySolutions, emptyTools, mapApps, mapEmployees, mapSkills, mapStats, } from "./mapping.js";
/** 端点前缀：门户 VITE_API_BASE 指向「<平台对外地址><前缀>」（默认 /api/portal）。 */
export function portalPrefix() {
    const raw = (process.env.PORTAL_API_PREFIX ?? '/api/portal').trim().replace(/\/+$/, '');
    return raw === '' ? '/api/portal' : (raw.startsWith('/') ? raw : `/${raw}`);
}
/** 数据通道总开关（默认开；PORTAL_SYNC=off 停用端点与留痕，门户侧降级展示内置样板）。 */
export function portalEnabled() {
    return String(process.env.PORTAL_SYNC ?? 'on').trim().toLowerCase() !== 'off';
}
/** 平台对外基址：拼进 downloadUrl 等需要绝对地址的字段（反代/换址时环境变量覆盖）。 */
export function portalPublicBase() {
    return (process.env.PORTAL_PUBLIC_BASE ?? 'http://192.168.0.7:7300').trim().replace(/\/+$/, '');
}
const ENDPOINTS = ['apps', 'employees', 'solutions', 'tools', 'skills', 'stats'];
export class PortalFeedService extends Service {
    static provide = 'portalFeed';
    /** 单端点契约快照（端点应答唯一出口；CLI/自测亦可复用）。 */
    feed(endpoint) {
        const mctx = this.mappingCtx();
        switch (endpoint) {
            case 'apps': return mapApps(this.ctx.resourceCore.list('app'), mctx);
            case 'employees': return mapEmployees(this.ctx.resourceCore.list('agent'), mctx);
            case 'solutions': return emptySolutions();
            case 'tools': return emptyTools();
            case 'skills': return mapSkills(this.ctx.skillHub.skills().all(), mctx);
            case 'stats': return mapStats({
                apps: mapApps(this.ctx.resourceCore.list('app'), mctx).length,
                employees: mapEmployees(this.ctx.resourceCore.list('agent'), mctx).length,
                skills: mapSkills(this.ctx.skillHub.skills().all(), mctx).length,
                mcp: this.ctx.mcpRegistry.services().all()
                    .filter((service) => service.status === 'online' || service.status === 'gray').length,
            });
            default: return undefined;
        }
    }
    /**
     * 已上架技能包字节（downloadUrl 的应答端；api.md v1.1 §4.7：须携带门户登录令牌）。
     * 仅 status=published 的当前已发布版本可取；经 skillHub.download 登记下载计量
     * （内部自带容错），再取与 NAS 上架产物同源的 zip 字节。
     * A3：取包与清单同口径——只服务 visibility='all' 的公开项，组织受限项按不存在处理（此前任何
     * 有效令牌都能下载 orgs / groups 项的完整包）。
     * 审计口径（谁在下载）：actor=解析出的平台用户，detail 带令牌通道与来源 IP。
     */
    skillPackage(skillId, downloader) {
        try {
            const skill = this.ctx.skillHub.skills().get(skillId);
            if (!skill || skill.status !== 'published' || (skill.visibility ?? 'all') !== 'all')
                return undefined;
            const version = skill.currentVersion;
            const published = skill.versions.find((item) => item.version === version && item.status === 'published');
            if (!published)
                return undefined;
            const pkg = this.ctx.skillHub.packageOf(skillId, version);
            try {
                this.ctx.skillHub.download(skillId, version, { id: downloader.id, name: downloader.name }, { subjectType: downloader.subjectType ?? 'user' });
            }
            catch {
                // 下载计量失败不阻断取包
            }
            try {
                this.ctx.audit.record({
                    type: 'invoke', actorType: 'human', actorId: downloader.id, actorName: downloader.name,
                    action: 'portal.skill.download', resourceType: 'skill', resourceId: skillId, resourceName: skill.name,
                    result: 'ok',
                    detail: `门户登录下载：via=${downloader.via} version=${version} bytes=${pkg.buffer.length}${downloader.ip ? ` ip=${downloader.ip}` : ''}`,
                });
            }
            catch {
                // 留痕失败不阻断下载
            }
            return { buffer: pkg.buffer, filename: pkg.filename };
        }
        catch {
            return undefined;
        }
    }
    /**
     * 下载者身份解析（api.md v1.1 §4.7：必须登录才可下载）。Bearer 令牌 → 平台用户；
     * 兼容门户持有的两类令牌：平台会话令牌（dst1.*，authn.verify）与 OIDC access token
     * （门户 OIDC 登录换取；userinfo 校验含 token_use/有效客户端/jti 吊销/用户实时状态）。
     * 缺失或解析失败返回 undefined（路由层回 401，不泄露技能存在性）。
     */
    resolveDownloader(authorization, origin) {
        const raw = typeof authorization === 'string' ? authorization.trim() : '';
        if (!/^bearer\s+/i.test(raw))
            return undefined;
        const token = raw.replace(/^bearer\s+/i, '').trim();
        if (!token)
            return undefined;
        try {
            const verified = this.ctx.authn.verify(token);
            const principal = verified.principal;
            const userId = principal.refType === 'user' ? principal.refId ?? '' : '';
            if (userId) {
                const user = this.ctx.iam.users().get(userId);
                if (user && user.status === 'active')
                    return { id: user.id, name: user.displayName, via: 'session', subjectType: 'user' };
            }
            // 机器主体（如门户后端凭证的服务端到服务端拉取）：以主体身份计量，不冒充个人；
            // 计量归因按凭证关联资源（agent: / app:，C3）
            return {
                id: principal.id, name: principal.name, via: 'machine',
                subjectType: principal.refType === 'agent' || principal.refType === 'app' ? principal.refType : 'user',
            };
        }
        catch {
            // 非 dst1 形态令牌，继续按 OIDC 解析
        }
        try {
            // origin 提供时 iss 同步接受请求面派生值（#15：公网域名签发的 OIDC 令牌在同域名下解析通过）
            const claims = this.ctx.oidc.userinfo(token, origin);
            return { id: String(claims.sub ?? ''), name: String(claims.name ?? claims.preferred_username ?? ''), via: 'oidc' };
        }
        catch {
            return undefined;
        }
    }
    mappingCtx() {
        const prefix = portalPrefix();
        return {
            deptName: (orgId) => {
                try {
                    return this.ctx.iam.orgs().get(orgId)?.name ?? '';
                }
                catch {
                    return '';
                }
            },
            skillName: (skillId) => {
                try {
                    return this.ctx.skillHub.skills().get(skillId)?.name ?? skillId;
                }
                catch {
                    return skillId;
                }
            },
            skillDownloadUrl: (skillId) => `${portalPublicBase()}${prefix}/skills/${skillId}/download`,
            // P1-03（安全审查 2026-10-31）：匿名门户默认隐藏机密级资产（opt-out：PORTAL_HIDE_CONFIDENTIAL=0
            // 显式关闭）——旧版默认全量公开、需显式开启脱敏，公网匿名清单泄露内部资产拓扑
            hideConfidential: String(process.env.PORTAL_HIDE_CONFIDENTIAL ?? '1').trim() !== '0',
        };
    }
}
// ---- CORS（契约 §6：门户为浏览器跨域直连，必须放行，否则门户无法访问） --------------
/** 生产门户来源。 */
const PRODUCTION_PORTAL_ORIGINS = ['http://192.168.0.4:8092'];
/** 门户侧显式追加来源（逗号分隔，如 http://192.168.0.4:8092,http://portal.example:8092）。 */
function extraOrigins() {
    return new Set(String(process.env.PORTAL_CORS_ORIGINS ?? '')
        .split(',').map((item) => item.trim()).filter(Boolean));
}
/** 门户开发服务器监听 0.0.0.0:8443（本地开发为 localhost，内网同事为各自 IP）。 */
function isPortalDevOrigin(origin) {
    try {
        const url = new URL(origin);
        const host = url.hostname.toLowerCase();
        const intranet = host === 'localhost' || host === '127.0.0.1' || host === '::1'
            || /^10\.\d+\.\d+\.\d+$/.test(host)
            || /^192\.168\.\d+\.\d+$/.test(host)
            || /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(host);
        return intranet && (url.port === '8443' || url.port === '8092');
    }
    catch {
        return false;
    }
}
/** 允许则回显来源（无凭证，契约不需要 credentials），否则仅回 Vary。 */
function corsHeaders(origin) {
    const value = typeof origin === 'string' ? origin : '';
    const allowed = value !== ''
        && (PRODUCTION_PORTAL_ORIGINS.includes(value) || isPortalDevOrigin(value) || extraOrigins().has(value));
    return allowed
        ? { vary: 'Origin', 'access-control-allow-origin': value }
        : { vary: 'Origin' };
}
/** 契约包装应答（{code, message, data}，code 0/200 门户视为成功；no-cache 保证刷新即可见）。 */
function respond(exchange, status, payload, headers) {
    if (exchange.res.headersSent)
        return;
    exchange.res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-cache',
        ...headers,
    });
    exchange.res.end(JSON.stringify(payload));
}
export const name = 'portal';
export const inject = ['httpServer', 'platformBus', 'resourceCore', 'iam', 'skillHub', 'mcpRegistry', 'audit', 'authn', 'oidc'];
export function apply(ctx) {
    const service = new PortalFeedService(ctx);
    if (portalEnabled()) {
        const prefix = portalPrefix();
        // 门户端点为公开只读（契约 §3：无鉴权）——在 console 鉴权中间件之前截获本前缀请求，
        // 自带 CORS 与契约应答，其余路径原样放行。注册顺序要求本插件先于 console 装配
        // （boot-all / cordis.yml 已按此声明）。
        ctx.effect(() => ctx.httpServer.use((exchange) => {
            if (exchange.path !== prefix && !exchange.path.startsWith(`${prefix}/`))
                return;
            const headers = corsHeaders(exchange.headers.origin);
            if (exchange.method === 'OPTIONS') {
                if (!exchange.res.headersSent) {
                    exchange.res.writeHead(204, {
                        ...headers,
                        'access-control-allow-methods': 'GET, OPTIONS',
                        // authorization：门户 v1.1 起下载须携带 Bearer 登录令牌（预检必须放行该自定义头）
                        'access-control-allow-headers': 'authorization, content-type',
                        'access-control-max-age': '600',
                    });
                    exchange.res.end();
                }
                return true;
            }
            if (exchange.method !== 'GET' && exchange.method !== 'HEAD') {
                respond(exchange, 405, { code: 40500, message: t('门户契约为只读 GET，不支持该方式'), data: null }, headers);
                return true;
            }
            // 技能包下载（downloadUrl 的应答端）：api.md v1.1 §4.7 —— 必须登录（Bearer 门户令牌），
            // 未带/无效令牌一律 401 契约错误（先于存在性判断，不泄露技能 ID），CORS 头照常携带（浏览器可读）
            const downloadMatch = exchange.path.slice(prefix.length).match(/^\/skills\/([^/]+)\/download$/);
            if (downloadMatch) {
                const downloader = service.resolveDownloader(exchange.headers.authorization, exchange);
                if (!downloader) {
                    respond(exchange, 401, { code: 40100, message: t('下载需要登录：请携带门户登录令牌（Authorization: Bearer <token>）'), data: null }, headers);
                    return true;
                }
                const ip = String(exchange.raw.socket?.remoteAddress ?? 'unknown');
                const pkg = service.skillPackage(decodeURIComponent(downloadMatch[1]), { ...downloader, ip });
                if (!pkg) {
                    respond(exchange, 404, { code: 40400, message: t('技能不存在或未上架，无可下载包'), data: null }, headers);
                    return true;
                }
                try {
                    if (!exchange.res.headersSent) {
                        // HTTP 头仅允许 ISO-8859-1：ASCII 兜底名（非 ASCII 字符替换为 _）+ RFC 5987 UTF-8 扩展名
                        const asciiName = pkg.filename.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, "'");
                        exchange.res.writeHead(200, {
                            'content-type': 'application/zip',
                            'content-length': pkg.buffer.length,
                            'content-disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(pkg.filename)}`,
                            'cache-control': 'no-cache',
                            ...headers,
                        });
                        exchange.res.end(pkg.buffer);
                    }
                }
                catch (error) {
                    console.error('[portal] 技能包下载应答失败', error);
                    respond(exchange, 500, { code: 50000, message: t('技能包读取失败，请稍后重试'), data: null }, headers);
                }
                return true;
            }
            const tail = exchange.path.slice(prefix.length).replace(/^\/+|\/+$/g, '');
            if (tail === '') {
                // 端点发现：联调自检入口（curl <BASE>/ 应看到端点清单）
                respond(exchange, 200, {
                    code: 0,
                    message: 'ok',
                    data: {
                        service: 'portal-feed',
                        contract: 'api.md v1.1',
                        endpoints: ENDPOINTS,
                        subResources: [t('skills/:id/download（技能包下载，须 Bearer 登录令牌：未登录 401，审计谁在下载）')],
                        generatedAt: new Date().toISOString(),
                    },
                }, headers);
                return true;
            }
            if (!ENDPOINTS.includes(tail)) {
                respond(exchange, 404, { code: 40400, message: t('门户端点不存在：{endpoint}', { endpoint: tail }), data: null }, headers);
                return true;
            }
            respond(exchange, 200, { code: 0, message: 'ok', data: service.feed(tail) }, headers);
            return true;
        }));
    }
    else {
        ctx.logger('portal').info('门户数据通道已停用（PORTAL_SYNC=off），门户将降级展示内置样板数据');
    }
    // 可见性留痕：应用/数字员工上下线 → 审计记录。门户为拉取模式，留痕仅为运营可观测
    // （「何时对门户可见/不可见」），无任何外呼动作。
    const visibilityTrail = [
        [PlatformEvents.AppOnlined, 'app', 'portal.feed.app.visible'],
        [PlatformEvents.AppOfflined, 'app', 'portal.feed.app.hidden'],
        [PlatformEvents.AgentOnlined, 'agent', 'portal.feed.employee.visible'],
        [PlatformEvents.AgentOfflined, 'agent', 'portal.feed.employee.hidden'],
    ];
    for (const [event, resourceType, action] of visibilityTrail) {
        ctx.platformBus.on(event, (payload) => {
            const record = payload;
            try {
                ctx.audit.record({
                    type: 'change', actorType: 'system', actorId: 'portal-feed', actorName: '门户数据通道',
                    action, resourceType, resourceId: record?.id ?? '', resourceName: record?.name ?? '',
                    result: 'ok', detail: '门户拉取模式：资源对门户可见性已变化，门户刷新页面即可见',
                });
            }
            catch {
                // 留痕失败不阻断业务事件链
            }
        });
    }
}
