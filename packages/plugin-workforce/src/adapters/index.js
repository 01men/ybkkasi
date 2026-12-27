import { Service } from '@deepseek-ai/cordis';
import { createMcpAdapter } from "./mcp.js";
import { createConnectorAdapter } from "./connector.js";
import { createModelAdapter } from "./model.js";
import { createSkillAdapter } from "./skill.js";
import { createNasAdapter } from "./nas.js";
import { createAppAdapter } from "./app.js";
export class AdapterRegistryService extends Service {
    static provide = 'workforceAdapters';
    adapters = new Map();
    constructor(ctx) {
        super(ctx, 'workforceAdapters');
        // 六个内建适配器（ctx 以结构化探测面传入，适配器不依赖具体服务类；
        // 探测面形状即各适配器文件内的 Probe 接口——网关 additive 扩展由组4/5 落地）
        const probeCtx = ctx;
        for (const adapter of [
            createMcpAdapter({ mcpRegistry: probeCtx.mcpRegistry }),
            createConnectorAdapter({ connectorHub: probeCtx.connectorHub }),
            createModelAdapter({ modelGateway: probeCtx.modelGateway }),
            createSkillAdapter({ skillHub: probeCtx.skillHub }),
            createNasAdapter({ nasRegistry: probeCtx.nasRegistry, workforceArtifacts: probeCtx.workforceArtifacts }),
            createAppAdapter(ctx),
        ]) {
            this.register(adapter);
        }
    }
    get(kind) {
        return this.adapters.get(kind);
    }
    register(adapter) {
        this.adapters.set(adapter.kind, adapter);
    }
}
