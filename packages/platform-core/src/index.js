import { StorageService } from "./storage.js";
import { PlatformBusService } from "./bus.js";
import { ToolRuntimeLite } from "./tools-lite.js";
import { HttpServerService } from "./http.js";
import { SqliteTxnService } from "./sqlite.js";
import { WorkforcePolicyRegistry } from "./workforce-port.js";
import { BehaviorService } from "./behavior.js";
import { ScenegraphService } from "./scenegraph.js";
export * from "./storage.js";
export * from "./storage-sqlite.js";
export * from "./bus.js";
export * from "./tools-lite.js";
export * from "./http.js";
// OpenAPI 接口面投影（issue #6）：由 declaredRoutes 台账生成 3.0.3 文档，/api/openapi.json 据此伺服
export * from "./openapi.js";
export * from "./rest-gate.js";
export * from "./principal.js";
// 策略决策点 + 全链 trace 基元（MCP 治理契约 §11/§14，W3-T5）
export * from "./pdp.js";
export * from "./trace.js";
export * from "./ids.js";
export * from "./sensitive.js";
export * from "./sqlite.js";
export * from "./workforce-port.js";
export * from "./host-bridge.js";
export * from "./yaml.js";
export * from "./zip.js";
export * from "./plugin-ctx.js";
export * from "./version.js";
export * from "./behavior.js";
export * from "./scenegraph.js";
export * from "./signature.js";
export * from "./boot-probe.js";
// 平台资产统一业务分类（Skill/Agent/应用/MCP/A2A 各板块共用口径）
export * from "./taxonomy.js";
export const name = 'platform-core';
export async function apply(ctx, config = {}) {
    const storage = new StorageService(ctx, { dataDir: config.dataDir });
    ctx.plugin(PlatformBusService);
    ctx.plugin(SqliteTxnService, { dataDir: config.dataDir });
    // 数字员工工作策略登记器（窄端口）：plugin-workforce ready 后登记实现，
    // 资源网关/exec-hub 经 ctx.workforcePolicy 消费（装配顺序无关，防循环依赖）
    ctx.plugin(WorkforcePolicyRegistry);
    if (config.provideToolRuntime !== false) {
        ctx.plugin(ToolRuntimeLite);
    }
    const http = new HttpServerService(ctx, config.http ?? {});
    // 集合恢复必须先于一切业务集合读取（form B 教训：boot-all 的 restoreAll 在 loader
    // 链路不存在，集合全空 → 演示种子重种撞幂等键 fatal）。apply 异步化，loader 会等待。
    await storage.start();
    await storage.restoreAll();
    // behavior 行为事件管道（WP-03/D6）：端点随基础层装配，鉴权依赖 console 中间件 + 本端点双层校验
    ctx.plugin(BehaviorService);
    // 行业场景图谱服务（review-dsh-agent-panel-v2 Phase 2）：内置资产通道装载 + scenegraph.updated 热刷新
    ctx.plugin(ScenegraphService);
    if (config.startHttp !== false) {
        void http.start().then(() => {
            ctx.logger('platform-core').info(`HTTP 服务已启动：http://${http.host}:${http.port}`);
        }, (error) => {
            ctx.logger('platform-core').error('HTTP 服务启动失败', error);
        });
    }
}
