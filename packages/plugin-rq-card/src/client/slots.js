/**
 * 注入面类型（InjectFace / PropsRuntime 组合，spike §4.1 文件清单的 slots.ts）。
 *
 * 两个 slot 条目的 props 形状：
 *   - ExecutionCard ← `tool.call.toolview` 键位槽：owner（ui-tool 的 ToolCallTree）
 *     提供 callId/toolName/block/cwd/openFile/inspect；InjectFace 展开本插件
 *     inject 回调的产物；PropsLocale 绑定 `rq-card` 词典座位。
 *   - RqFeedback ← `conversation.chat.assistant-actions` list 槽：owner 提供
 *     messageId（spike §2.4 证据 D2）。
 *
 * 全部 dsh 包引用都是 type-only（编译期擦除，不进 bundle、不触构建纯度门禁）。
 * @module @dsh-ops/plugin-rq-card/client/slots
 */
export {};
