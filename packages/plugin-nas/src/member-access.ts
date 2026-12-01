/**
 * NAS 成员文件访问面的准入（C2，2026-12-01）——REST 与工具面同口径的单点。
 *
 * 此前文件读写权限点只有 developer / auditor / resource_admin 持有（nas.read / nas.write），
 * 普通成员没有任何通道能访问 NAS 文件；要用文件就得给管理权。现补 nas.fs.use：
 *   - 持管理权限点（nas.read / nas.write）或 '*'：沿用既有口径（管理员面），不经本判定的数据权限；
 *   - 仅持 nas.fs.use（成员面）：须同时满足——在册人类账号（机器身份不走成员面）、
 *     该 NAS 对调用者可达（资产归属底座：负责人 / 归属组织 / 单独授权）、逐路径过数据权限引擎
 *     （平台侧强制，不受网关观察模式影响）。
 */
import type { Context } from '@deepseek-ai/cordis'
import { NasMemberAccessDeniedError, type AuthzOp } from './authz.ts'
import { t } from '../../platform-i18n/src/index.ts'

/** 调用方身份：CallerInfo（REST）与 ToolPrincipal（工具面）的公共子集。 */
export interface NasFsCaller {
  kind: 'human' | 'machine'
  principalId: string
  userId?: string
  refType?: string
  refId?: string
  name: string
  permissions: string[]
}

export type NasFsOp = 'read' | 'download' | 'write' | 'delete'

const AUTHZ_OP_OF: Record<NasFsOp, AuthzOp> = { read: 'read', download: 'download', write: 'write', delete: 'delete' }
const MANAGE_POINT_OF: Record<NasFsOp, string> = { read: 'nas.read', download: 'nas.read', write: 'nas.write', delete: 'nas.write' }

export type NasFsSurface = 'manager' | 'member'

/** 成员面准入抛错的原因类别（调用方按类别映射传输语义）。 */
export class NasFsDeniedError extends Error {
  readonly code: 'NAS_FS_DENIED'
  constructor(message: string) {
    super(message)
    this.name = 'NasFsDeniedError'
  }
}

function softOf<T>(ctx: Context, key: string): T | undefined {
  try {
    return (ctx as { reflect?: { get(name: string, strict?: boolean): unknown } }).reflect?.get(key, false) as T | undefined
  } catch {
    return undefined
  }
}

/**
 * 文件操作的准入判定。返回调用方所在的面：manager（管理员面，既有口径）/ member（成员面，已过
 * 资产可达与数据权限引擎）。不满足即抛错：
 *   - NasFsDeniedError：缺身份 / 机器身份走成员面 / 缺权限点 / 资产不可达或底座未装配；
 *   - NasMemberAccessDeniedError：数据权限引擎 deny（携带裁决编号与原因）。
 * paths 为空（如列出共享根）按根路径 '/' 判定。
 */
export function admitNasFsCall(ctx: Context, caller: NasFsCaller | undefined, nasId: string, paths: string[], op: NasFsOp, surface: string): NasFsSurface {
  if (!caller) throw new NasFsDeniedError(t('缺少调用者身份，文件操作 fail-closed 拒绝执行'))
  const managePoint = MANAGE_POINT_OF[op]
  if (caller.permissions.includes('*') || caller.permissions.includes(managePoint)) return 'manager'

  // -- 成员面 -----------------------------------------------------------------
  if (caller.kind !== 'human' || !caller.userId) {
    throw new NasFsDeniedError(t('机器身份不走成员文件访问面：请使用持 {point} 的凭证', { point: managePoint }))
  }
  if (!caller.permissions.includes('nas.fs.use')) {
    throw new NasFsDeniedError(t('缺少权限点：需要 {point} 或 nas.fs.use', { point: managePoint }))
  }
  // 资产可达：该 NAS 须对调用者可用（负责人 / 归属组织 / 单独授权 / 管理员兜底）；不可达按不存在处理
  const scope = softOf<{ access(type: string, id: string, actor: Record<string, unknown>): { allowed: boolean; decisionId: string; decisionReasons: string[] }; recordDenied(type: string, id: string, actor: Record<string, unknown>, verdict: { decisionId: string; decisionReasons: string[] }, path?: string): void }>(ctx, 'assetScope')
  if (!scope) throw new NasFsDeniedError(t('资产归属与授权底座未装配，成员文件访问面不可用（fail-closed）'))
  const verdict = scope.access('nas', nasId, caller)
  if (!verdict.allowed) {
    scope.recordDenied('nas', nasId, caller, verdict, surface)
    throw new NasFsDeniedError(t('NAS 资产不存在或对当前调用者不可用：{id}', { id: nasId }))
  }
  // 数据权限引擎：平台侧强制，逐路径判定（任一路径 deny 即整体拒绝）
  const authz = softOf<{ assertMemberFileAccess(input: { nasId: string; userId: string; paths: string[]; op: AuthzOp; caller?: string }): unknown }>(ctx, 'nasAuthz')
  if (!authz) throw new NasFsDeniedError(t('数据权限引擎未装配，成员文件访问面不可用（fail-closed）'))
  authz.assertMemberFileAccess({ nasId, userId: caller.userId, paths: paths.length > 0 ? paths : ['/'], op: AUTHZ_OP_OF[op], caller: surface })
  return 'member'
}
