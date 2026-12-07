import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';

const log = createLogger('permission-sync');

/**
 * Bring one side's `permissions` and system `roles` rows in line with its
 * catalogue in code (admin: Phase 40.1, workspace: Phase 40.5). Run at boot.
 *
 * Custom roles hold foreign keys to permission rows, so every permission in
 * the catalogue needs a row; rows on this side that left the catalogue are
 * deleted, which removes them from every role at once. System roles are
 * rewritten from code every time — they are not editable, and a row that
 * drifted from the code would make the roles screen lie.
 *
 * @param {object} catalogue
 * @param {'ADMIN'|'TENANT'} catalogue.side
 * @param {Array<{ key: string, actions: Array<{ key: string, label: string }> }>} catalogue.resources
 * @param {string[]} catalogue.permissions  every key, `resource:action`
 * @param {Record<string, { key: string, name: string, description: string }>} catalogue.systemRoles
 * @param {(role: string) => Set<string>} catalogue.permissionsOfRole
 */
export async function syncPermissionCatalogue({ side, resources, permissions, systemRoles, permissionsOfRole }) {
  await runAsSystem(`sync the ${side.toLowerCase()} permission catalogue`, async () => {
    for (const resource of resources) {
      for (const action of resource.actions) {
        const key = `${resource.key}:${action.key}`;
        await prisma.permission.upsert({
          where: { side_key: { side, key } },
          update: { group: resource.key, description: action.label },
          create: { side, key, group: resource.key, description: action.label },
        });
      }
    }

    // On the admin side only `resource:action` keys are the catalogue's (older
    // dotted rows are left alone); the workspace side is wholly catalogue.
    const stale = await prisma.permission.deleteMany({
      where:
        side === 'ADMIN'
          ? { side, key: { contains: ':', notIn: permissions } }
          : { side, key: { notIn: permissions } },
    });

    const rows = await prisma.permission.findMany({
      where: { side, key: { in: permissions } },
      select: { id: true, key: true },
    });
    const idOf = new Map(rows.map((row) => [row.key, row.id]));

    for (const [role, entry] of Object.entries(systemRoles)) {
      const record = await prisma.role.upsert({
        where: { side_key: { side, key: entry.key } },
        update: { name: entry.name, description: entry.description, isSystem: true },
        create: { side, key: entry.key, name: entry.name, description: entry.description, isSystem: true },
      });
      const wanted = [...permissionsOfRole(role)].map((key) => idOf.get(key)).filter(Boolean);
      await prisma.$transaction([
        prisma.rolePermission.deleteMany({ where: { roleId: record.id } }),
        prisma.rolePermission.createMany({
          data: wanted.map((permissionId) => ({ roleId: record.id, permissionId })),
        }),
      ]);
    }

    log.info({ side, permissions: permissions.length, removed: stale.count }, 'Permission catalogue synced');
  });
}
