import { Service } from '@deepseek-ai/cordis';
/** adapter：把宿主 webServer 结构收窄为 HostWebPort（可选能力按存在性收窄）。 */
export function createHostWebPort(webServer) {
    const port = {
        register: (route) => webServer.register(route),
    };
    if (typeof webServer.tapIndex === 'function') {
        const tapIndex = webServer.tapIndex.bind(webServer);
        port.tapIndex = (transform) => tapIndex(transform);
    }
    return port;
}
// ---------------------------------------------------------------------------
// 登记器
// ---------------------------------------------------------------------------
/**
 * 宿主桥登记器（platform-core 持有；接线方式对齐 WorkforcePolicyRegistry）。
 * plugin-dsh-bridge 装配时把包装后的端口登记进来，其余服务/测试经 port() 取用。
 * 独立宿主（无 dsh webServer）端口保持空缺 = null，消费方自行降级。
 *
 * W5 边界注：platform-core 的 apply 不装配本登记器（保持既有装配面零变化），
 * 由 plugin-dsh-bridge 侧「探测或直挂」自举（对齐其 IdentityBindingService 的
 * 自提供规避法）——真实 cordis 树上挂在 ctx.hostBridge，轻量 ctx（selftest
 * 服务视图）登记静默跳过，端口本地直用，对外行为不变。
 */
export class HostBridgeRegistry extends Service {
    static provide = 'hostBridge';
    web = null;
    constructor(ctx) {
        super(ctx, 'hostBridge');
    }
    registerWebPort(port) {
        this.web = port;
        try {
            this.ctx.platformBus?.emit('hostBridge.port.ready', { at: new Date().toISOString() });
        }
        catch {
            // platformBus 未注入当前 fiber 时跳过通知（cordis 严格服务访问）
        }
    }
    /** 未登记返回 null：消费方据此降级（对齐 workforce port() 语义）。 */
    port() {
        return this.web;
    }
    isReady() {
        return this.web !== null;
    }
}
