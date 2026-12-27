/**
 * ToolRuntime-lite：dsh ToolRuntime 的独立宿主实现（服务键与 dsh 相同：`tools`）。
 *
 * - 注册契约对齐 dsh：ToolDefinition = { name, description, parameters(JSON Schema),
 *   output: { schema, render }, execute(args, exec) }，注册时校验 output 声明。
 * - execute() 冻结参数快照、运行 guard 链、校验规范值、经 render 产出内容块。
 * - 在完整 dsh 运行时中，本服务不加载（provideToolRuntime=false），
 *   同一批插件定义直接注册到真正的 ToolRuntime，模型即可调用。
 */
import { randomUUID } from 'node:crypto';
import { Service } from '@deepseek-ai/cordis';
export class ToolRuntimeLite extends Service {
    static provide = 'tools';
    definitions = new Map();
    guards = [];
    contextualGuards = [];
    interceptors = [];
    constructor(ctx) {
        super(ctx, 'tools');
    }
    register(definition) {
        for (const fn of this.interceptors)
            definition = fn(definition);
        const { name, output } = definition;
        if (typeof name !== 'string' || !name)
            throw new TypeError(`[tools] 工具名必须是非空字符串`);
        if (output === undefined || typeof output !== 'object' || typeof output.render !== 'function') {
            throw new TypeError(`工具 "${name}" 必须声明 output { schema, render }`);
        }
        // OPT-P2-04：schema 强校验——契约强度对齐原报告叙述（此前只查 render 不查 schema）
        if (output.schema === undefined || output.schema === null || typeof output.schema !== 'object' || Array.isArray(output.schema)) {
            throw new TypeError(`工具 "${name}" 必须声明 output.schema（非空对象根，JSON Schema）`);
        }
        if (this.definitions.has(name))
            throw new Error(`[tools] 工具名重复：${name}`);
        this.definitions.set(name, definition);
        try {
            this.ctx.platformBus?.emit('tools/change', { kind: 'register', name });
        }
        catch {
            // platformBus 未注入当前 fiber 时跳过通知（cordis 严格服务访问）
        }
        return () => {
            this.definitions.delete(name);
        };
    }
    guard(guard) {
        this.guards.push(guard);
        return () => {
            const index = this.guards.indexOf(guard);
            if (index >= 0)
                this.guards.splice(index, 1);
        };
    }
    /**
     * 上下文型 guard 注册器（D02/D03 additive）：注册的 guard 在旧 guard 链全部通过后
     * 运行，按注册顺序执行并注入 principal/callId。任一返回拒绝原因即短路（与旧 guard
     * 同款失败形态：isError + 中文拒绝文案）。返回注销函数。
     */
    guardContext(guard) {
        if (typeof guard !== 'function')
            throw new TypeError('[tools] guardContext 的 guard 必须是函数');
        this.contextualGuards.push(guard);
        return () => {
            const index = this.contextualGuards.indexOf(guard);
            if (index >= 0)
                this.contextualGuards.splice(index, 1);
        };
    }
    /**
     * 注册级拦截器（OPT-P1-03 正式扩展点）：此后所有 register 先经拦截链再入表。
     * 供 connect 远程转发等横切能力挂在契约上，取代原型猴补丁。返回注销函数。
     */
    intercept(fn) {
        if (typeof fn !== 'function')
            throw new TypeError('[tools] intercept 的拦截器必须是函数');
        this.interceptors.push(fn);
        return () => {
            const index = this.interceptors.indexOf(fn);
            if (index >= 0)
                this.interceptors.splice(index, 1);
        };
    }
    /**
     * 已注册工具的执行体包扎（OPT-P1-03 正式扩展点）：用 wrap 替换当前 execute，
     * wrap 收到原执行体、返回新执行体。返回还原函数（按包扎时的现场逆向恢复）。
     * 工具不存在抛 TypeError（不静默）。
     */
    decorate(name, wrap) {
        const definition = this.definitions.get(name);
        if (!definition)
            throw new Error(`[tools] decorate 目标工具不存在：${name}`);
        if (typeof wrap !== 'function')
            throw new TypeError(`[tools] decorate 的 wrap 必须是函数（工具 ${name}）`);
        const previous = definition.execute;
        definition.execute = wrap(previous);
        return () => {
            definition.execute = previous;
        };
    }
    schemas() {
        return [...this.definitions.values()].map(({ name, description, parameters, plugin, permission }) => ({
            name,
            description,
            parameters,
            plugin,
            permission,
        }));
    }
    has(name) {
        return this.definitions.has(name);
    }
    async execute(input) {
        const started = Date.now();
        const callId = randomUUID();
        const name = input.name;
        const args = input.arguments ?? {};
        const base = { callId, name };
        const definition = this.definitions.get(name);
        if (!definition) {
            return { ...base, isError: true, content: [{ type: 'text', text: `未知工具：${name}` }], error: { message: `未知工具：${name}` }, durationMs: 0 };
        }
        for (const guard of this.guards) {
            const reason = guard({ name, arguments: args });
            if (reason) {
                return { ...base, isError: true, content: [{ type: 'text', text: `调用被拒绝：${reason}` }], error: { message: reason }, durationMs: Date.now() - started };
            }
        }
        // 上下文型 guard（D02/D03）：旧 guard 链之后运行，注入身份可见性（principal/callId）
        for (const guard of this.contextualGuards) {
            const reason = guard({ name, arguments: args, ...(input.principal ? { principal: input.principal } : {}), callId });
            if (reason) {
                return { ...base, isError: true, content: [{ type: 'text', text: `调用被拒绝：${reason}` }], error: { message: reason }, durationMs: Date.now() - started };
            }
        }
        const signal = input.signal ?? new AbortController().signal;
        const exec = { callId, name, signal, ...(input.principal ? { principal: input.principal } : {}) };
        try {
            const value = await definition.execute(structuredClone(args), exec);
            const content = safeRender(definition, args, value);
            return { ...base, isError: false, value, content, durationMs: Date.now() - started };
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { ...base, isError: true, content: [{ type: 'text', text: `工具执行失败：${message}` }], error: { message }, durationMs: Date.now() - started };
        }
    }
}
function safeRender(definition, args, value) {
    try {
        const rendered = definition.output.render(args, value);
        return Array.isArray(rendered) ? rendered : [{ type: 'text', text: JSON.stringify(value) }];
    }
    catch {
        return [{ type: 'text', text: JSON.stringify(value) }];
    }
}
export function defineTool(spec) {
    const properties = {};
    const required = [];
    for (const [key, param] of Object.entries(spec.parameters)) {
        const node = { type: param.type };
        if (param.description)
            node.description = param.description;
        if (param.enum)
            node.enum = param.enum;
        if (param.items)
            node.items = param.items;
        properties[key] = node;
        if (param.required)
            required.push(key);
    }
    const parameters = {
        type: 'object',
        properties,
        ...(required.length > 0 ? { required } : {}),
    };
    return {
        name: spec.name,
        description: spec.description,
        plugin: spec.plugin,
        ...(spec.permission !== undefined ? { permission: spec.permission } : {}),
        parameters,
        output: {
            schema: spec.output,
            render: spec.render ?? ((_args, value) => [
                { type: 'text', text: JSON.stringify(value, null, 2) },
            ]),
        },
        ...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),
        execute: spec.execute,
    };
}
