/**
 * adapter：把 dsh 客户端根 context 收窄为 HostClientPort。
 *   - slots.specDynamic 按存在性收窄 + 安全探测（缺席/抛错/非对象一律折叠为
 *     undefined，调用方按「槽不可用」降级——spike §5 既有语义前移到端口边界，
 *     旧版宿主不提供该 API 也无需升级即可运行）；
 *   - 其余能力面（inject/register/locale.register/effect）直通转发。
 */
export function createClientHostPort(ctx) {
    const slots = ctx.slots;
    const locale = ctx.locale;
    const root = ctx;
    const port = {
        slots: {
            inject: (slot, factory) => slots.inject(slot, factory),
            register: (spec, component) => slots.register(spec, component),
        },
        locale: {
            register: (namespace, dictionaries) => locale.register(namespace, dictionaries),
        },
        effect: (action, name) => root.effect(action, name),
    };
    if (typeof slots.specDynamic === 'function') {
        const specDynamic = slots.specDynamic.bind(ctx.slots);
        port.slots.specDynamic = (name) => {
            try {
                const spec = specDynamic(name);
                return typeof spec === 'object' && spec !== null ? spec : undefined;
            }
            catch {
                return undefined;
            }
        };
    }
    return port;
}
