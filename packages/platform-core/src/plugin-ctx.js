/** 平台能力 → ctx 服务名映射（裁剪白名单的依据）。 */
export const CAPABILITY_SERVICES = {
    'model-gateway.invoke': ['modelGateway'],
    'knowledgebase.read': [],
    'audit.emit': [],
    'usage.meter': ['usage'],
    'storage.scoped': [],
};
/**
 * 构造插件代理上下文：
 *   - platformBus.emit 强制盖 source: plugin:<id>，事件名强制收敛到 plugin:<id>: 前缀；
 *   - 平台服务访问按 approved capabilities 裁剪，越权访问抛错；
 *   - 平台内部发射路径（不带 source）对插件不可达。
 */
export function createPluginContext(ctx, options) {
    const { pluginId, capabilities } = options;
    const allowed = new Set(capabilities);
    const platformBus = {
        on: (event, cb) => ctx.platformBus.on(event, cb),
        /** 插件事件：只允许自有命名空间；总线层再强制一次 source 一致性。 */
        emit: (name, payload) => {
            if (!name.startsWith(`plugin:${pluginId}:`)) {
                throw new Error(`[plugin-ctx] 插件 ${pluginId} 只能发射 plugin:${pluginId}: 前缀的事件，收到：${name}`);
            }
            return ctx.platformBus.emit(name, payload, { source: `plugin:${pluginId}` });
        },
        recent: (limit) => ctx.platformBus.recent(limit),
    };
    const proxy = new Map();
    return {
        pluginId,
        capabilities: [...allowed],
        platformBus,
        /** 能力裁剪的服务访问入口：未授权服务抛错（运行时强制）。 */
        service(name) {
            const entry = Object.entries(CAPABILITY_SERVICES).find(([, services]) => services.includes(name));
            const capability = entry?.[0] ?? name;
            if (!allowed.has(capability) && !allowed.has('*')) {
                throw new Error(`[plugin-ctx] 插件 ${pluginId} 未获能力 ${capability}，禁止访问服务 ${name}（安装时审批的能力集为准）`);
            }
            if (!proxy.has(name)) {
                const target = ctx[name];
                if (target === undefined)
                    throw new Error(`[plugin-ctx] 平台服务不存在：${name}`);
                proxy.set(name, target);
            }
            return proxy.get(name);
        },
    };
}
