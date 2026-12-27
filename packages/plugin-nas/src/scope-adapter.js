import { entitySnapshot } from "../../plugin-resource-core/src/asset-scope.js";
import { t } from "../../platform-i18n/src/index.js";
export const name = 'nas-scope-adapter';
export const inject = ['assetScope', 'resourceCore', 'nasRegistry'];
export function apply(ctx) {
    const collection = () => ctx.resourceCore.collection('nas');
    const snapshotOf = (entity) => entitySnapshot(entity, 'nas', String(entity.attrs?.['description'] ?? '').slice(0, 80) || undefined);
    ctx.assetScope.registerAdapter({
        type: 'nas',
        // 管理员取 nas.write（纳管 / 上线）；文件读写由成员访问面按数据权限另行判定，不在归属底座展开
        adminPoints: ['nas.write'],
        describe: (id) => {
            const nas = collection().get(id);
            return nas ? snapshotOf(nas) : undefined;
        },
        list: () => ctx.resourceCore.list('nas').map(snapshotOf),
        setOrg: (id, orgId) => snapshotOf(collection().update(id, { orgId })),
        setOwner: (id, ownerId) => snapshotOf(collection().update(id, { ownerId })),
        offline: (id, actor, reason) => {
            const entity = ctx.nasRegistry.offline(id, actor.name, reason);
            void entity;
            return t('已下线（数据与授权规则保留，可重新上线）');
        },
    });
}
