import { t } from "../../platform-i18n/src/index.js";
const AUTHZ_OP_OF = { read: 'read', download: 'download', write: 'write', delete: 'delete' };
const MANAGE_POINT_OF = { read: 'nas.read', download: 'nas.read', write: 'nas.write', delete: 'nas.write' };
/** 成员面准入抛错的原因类别（调用方按类别映射传输语义）。 */
export class NasFsDeniedError extends Error {
    code;
    constructor(message) {
        super(message);
        this.name = 'NasFsDeniedError';
    }
}
function softOf(ctx, key) {
    try {
        return ctx.reflect?.get(key, false);
    }
    catch {
        return undefined;
    }
}
/**
 * 文件操作的准入判定。返回调用方所在的面：manager（管理员面，既有口径）/ member（成员面，已过
 * 资产可达与数据权限引擎）。不满足即抛错：
 *   - NasFsDeniedError：缺身份 / 机器身份走成员面 / 缺权限点 / 资产不可达或底座未装配；
 *   - NasMemberAccessDeniedError：数据权限引擎 deny（携带裁决编号与原因）。
 * paths 为空（如列出共享根）按根路径 '/' 判定。
 */
export function admitNasFsCall(ctx, caller, nasId, paths, op, surface) {
    if (!caller)
        throw new NasFsDeniedError(t('缺少调用者身份，文件操作 fail-closed 拒绝执行'));
    const managePoint = MANAGE_POINT_OF[op];
    if (caller.permissions.includes('*') || caller.permissions.includes(managePoint))
        return 'manager';
    // -- 成员面 -----------------------------------------------------------------
    if (caller.kind !== 'human' || !caller.userId) {
        throw new NasFsDeniedError(t('机器身份不走成员文件访问面：请使用持 {point} 的凭证', { point: managePoint }));
    }
    if (!caller.permissions.includes('nas.fs.use')) {
        throw new NasFsDeniedError(t('缺少权限点：需要 {point} 或 nas.fs.use', { point: managePoint }));
    }
    // 资产可达：该 NAS 须对调用者可用（负责人 / 归属组织 / 单独授权 / 管理员兜底）；不可达按不存在处理
    const scope = softOf(ctx, 'assetScope');
    if (!scope)
        throw new NasFsDeniedError(t('资产归属与授权底座未装配，成员文件访问面不可用（fail-closed）'));
    const verdict = scope.access('nas', nasId, caller);
    if (!verdict.allowed) {
        scope.recordDenied('nas', nasId, caller, verdict, surface);
        throw new NasFsDeniedError(t('NAS 资产不存在或对当前调用者不可用：{id}', { id: nasId }));
    }
    // 数据权限引擎：平台侧强制，逐路径判定（任一路径 deny 即整体拒绝）
    const authz = softOf(ctx, 'nasAuthz');
    if (!authz)
        throw new NasFsDeniedError(t('数据权限引擎未装配，成员文件访问面不可用（fail-closed）'));
    authz.assertMemberFileAccess({ nasId, userId: caller.userId, paths: paths.length > 0 ? paths : ['/'], op: AUTHZ_OP_OF[op], caller: surface });
    return 'member';
}
