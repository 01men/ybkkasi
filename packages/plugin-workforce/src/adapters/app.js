import { t } from "../../../platform-i18n/src/index.js";
const UNSUPPORTED = 'AI 应用机器 API 适配一期未开放（具备机器 API 的应用请经 MCP/Connector 显式接入）';
export function createAppAdapter(_ctx) {
    return {
        kind: 'app',
        async probeGrant(_spec, _resolution) {
            return { ok: false, message: t(UNSUPPORTED) };
        },
        async invoke(_input) {
            return { ok: false, message: t(UNSUPPORTED), gatewayRef: { outcome: 'denied' } };
        },
    };
}
